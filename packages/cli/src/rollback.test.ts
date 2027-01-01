import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { loadFixture } from '../../config-format/src/__fixtures__/load.ts';
import type { Io } from './io.ts';
import { run } from './main.ts';
import { startTestServer, type TestServer } from './test-server.ts';

// Fictional key, built at run time (the shape the server issues, obviously fake).
const KEY = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;
const PLAN_ID = '00000000-0000-4000-8000-000000000001';

let srv: TestServer;
let tmp: string;
let dir: string;
let first = '';
let second = '';
let touched = '';
before(async () => {
  srv = await startTestServer(KEY);
});
after(async () => {
  await srv.close();
});

const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: tmp, encoding: 'utf8' }).trim();

function put(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-cli-rollback-'));
  dir = join(tmp, 'pkg');
  srv.requests.length = 0;
  for (const [p, t] of loadFixture()) if (!p.startsWith('tests/access/')) put(p, t);
  put('environments/dev.yaml', `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: open\n`);
  touched = [...loadFixture().keys()].filter((p) => p.endsWith('.yaml') && !p.startsWith('environments/') && !p.startsWith('tests/access/')).sort()[0]!;
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'v1');
  first = git('rev-parse', 'HEAD');
  appendFileSync(join(dir, touched), '\n# second version\n');
  git('commit', '-q', '-am', 'v2');
  second = git('rev-parse', 'HEAD');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

interface Run { code: number; out: string; err: string }
async function wb(argv: string[]): Promise<Run> {
  let out = '';
  let err = '';
  const io: Io = {
    stdout: { write: (s) => ((out += s), true) },
    stderr: { write: (s) => ((err += s), true) },
    stdin: Readable.from([]),
    env: { WB_API_KEY_DEV: KEY, WB_SERVER_DEV: srv.url, WB_POLL_MS: '5' },
    cwd: tmp,
    home: join(tmp, 'home'),
    platform: 'linux',
    keychain: false,
  };
  const code = await run(argv, io);
  return { code, out, err };
}

const planDto = (): unknown => ({ id: PLAN_ID, status: 'ready', changes: [], findings: [], blocked: false, reportMarkdown: '# Plan\n', targetHash: 'h', expiresAt: '2030-01-01T00:00:00.000Z' });
const deployment = (): unknown => ({ id: 'd1', planId: PLAN_ID, commit: first, environment: 'dev', actorKind: 'api_key', startedAt: 't', finishedAt: 't', result: 'applied', verify: null, watch: null, warnings: [], webhooks: [] });
const posts = (): { url: string; body?: string }[] => srv.requests.filter((r) => r.method === 'POST');

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb rollback', () => {
  it('rollback plans the older commit and refuses on a dirty tree', async () => {
    srv.push = { plan: planDto(), deployment: deployment(), needs: null };

    // dirty tree: refused before anything is sent
    appendFileSync(join(dir, touched), '# not committed\n');
    const dirty = await wb(['rollback', '--env', 'dev', '--dir', dir, '--to', first]);
    assert.equal(dirty.code, 1);
    assert.match(dirty.err, /uncommitted changes/);
    assert.equal(posts().length, 0, 'nothing was sent');
    git('checkout', '--', '.');

    // clean: the files of the older commit are pushed, the working tree is not touched
    const ok = await wb(['rollback', '--env', 'dev', '--dir', dir, '--to', first]);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /Deployed d1/);
    const sent = JSON.parse(posts().find((p) => p.url.endsWith('/push'))!.body!) as { files: Record<string, string>; commit: string };
    assert.equal(sent.commit, first);
    assert.ok(!sent.files[touched]!.includes('second version'), 'the older content is sent');
    assert.ok(readFileSync(join(dir, touched), 'utf8').includes('second version'), 'the working tree keeps the newer content');
    assert.ok(!Object.keys(sent.files).some((p) => p.startsWith('environments/')), 'environment files stay local');
    assert.equal(git('rev-parse', 'HEAD'), second);
  });

  it('a push that needs approval is exit 1 and names the plan, as for apply', async () => {
    srv.push = { plan: planDto(), deployment: null, needs: 'approval' };
    const r = await wb(['rollback', '--env', 'dev', '--dir', dir, '--to', first]);
    assert.equal(r.code, 1);
    assert.match(r.err, /second person/);
  });

  it('[security] refuses a ref that is not a commit, an option-like ref and a missing --to, before anything is sent', async () => {
    for (const to of ['no-such-ref-xyz', '--output=/tmp/x', '-p', '$(id)']) {
      const r = await wb(['rollback', '--env', 'dev', '--dir', dir, `--to=${to}`]);
      assert.equal(r.code, 1, to);
    }
    assert.equal((await wb(['rollback', '--env', 'dev', '--dir', dir])).code, 1);
    assert.equal(posts().length, 0);
  });

  it('a commit without the package is refused', async () => {
    const empty = git('commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', 'empty');
    const r = await wb(['rollback', '--env', 'dev', '--dir', dir, '--to', empty]);
    assert.equal(r.code, 1);
    assert.match(r.err, /no package files/);
    assert.equal(posts().length, 0);
  });
});

describe('[platform] wb rollback: what is sent, and where git lives', () => {
  const sentFiles = (url: string): string[] => Object.keys((JSON.parse(posts().find((p) => p.url.endsWith(url))!.body!) as { files: Record<string, string> }).files).sort();

  it('with the package at the repository root, sends exactly what wb apply sends from that commit (no README, CI files, source or symlinks)', async () => {
    // a second repository whose root is the package, with other things in it
    rmSync(join(tmp, '.git'), { recursive: true, force: true });
    const root = join(tmp, 'rootrepo');
    mkdirSync(root);
    for (const [p, t] of loadFixture()) if (!p.startsWith('tests/access/')) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), t);
    }
    writeFileSync(join(root, 'environments/dev.yaml'), `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: open\n`);
    writeFileSync(join(root, 'README.md'), '# notes\n');
    mkdirSync(join(root, '.github'));
    writeFileSync(join(root, '.github/ci.yml'), 'on: push\n');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/x.ts'), 'export {};\n');
    symlinkSync('../wb.yaml', join(root, 'tables', 'linked.yaml'));
    symlinkSync('wb.yaml', join(root, 'also.yaml'));
    const g = (...a: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8' }).trim();
    g('init', '-q');
    g('add', '-A');
    g('commit', '-q', '-m', 'root');
    srv.push = { plan: planDto(), deployment: deployment(), needs: null };
    const first = await wb(['apply', '--env', 'dev', '--dir', root]);
    assert.equal(first.code, 0, first.err);
    const applied = sentFiles('/push');
    srv.requests.length = 0;
    expectOk(await wb(['rollback', '--env', 'dev', '--dir', root, '--to', 'HEAD']));
    const rolled = sentFiles('/push');
    assert.deepEqual(rolled, applied);
    assert.ok(!rolled.some((p) => /README|\.github|^src\/|linked|also/.test(p)), rolled.filter((p) => /README|github|src|linked|also/.test(p)).join(','));
  });

  it('works through a symlinked path to the package (the repository root is found by git, not by comparing paths)', async () => {
    srv.push = { plan: planDto(), deployment: deployment(), needs: null };
    const link = `${tmp}-link`; // outside the repository, so the tree stays clean
    symlinkSync(dir, link);
    let r: Run;
    try {
      r = await wb(['rollback', '--env', 'dev', '--dir', link, '--to', first]);
    } finally {
      rmSync(link, { force: true });
    }
    assert.equal(r.code, 0, r.err);
    assert.ok(sentFiles('/push').includes('wb.yaml'));
  });

  it('a file over the size limit is refused by its bytes, with a clear message', async () => {
    put('tables/huge.yaml', 'é'.repeat(9 * 1024 * 1024)); // 18 MB in UTF-8, 9 M characters
    git('add', '-A');
    git('commit', '-q', '-m', 'huge');
    const r = await wb(['rollback', '--env', 'dev', '--dir', dir, '--to', 'HEAD']);
    assert.equal(r.code, 1);
    assert.match(r.err, /file of the package at that commit is larger than/);
    assert.equal(posts().length, 0);
  });
});
