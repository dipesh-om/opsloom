import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { loadFixture, withLateFeeUses } from '../../config-format/src/__fixtures__/load.ts';
import { draftStub, FIELD_ORDER, parsePackage, renderPackage, renderYaml } from '@wb/config-format';
import { ConfigClient } from './client.ts';
import { keyVar, loadKey } from './credentials.ts';
import { readPackageDir, validateExport } from './fs-package.ts';
import type { Exec, Io } from './io.ts';
import { CliError } from './output.ts';
import { run } from './main.ts';
import { startTestServer, type TestServer } from './test-server.ts';

// Fictional key, built at run time (the shape the server issues, obviously fake).
const fakeKey = (): string => `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;
const KEY = fakeKey();

interface Run { code: number; out: string; err: string }
interface Ctx { dir: string; home: string; srv: TestServer }

let srv: TestServer;
let tmp: string;
before(async () => {
  srv = await startTestServer(KEY);
});
after(async () => {
  await srv.close();
});
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-cli-'));
  srv.requests.length = 0;
  srv.fail = null;
  srv.redirect = null;
  srv.jobs = [];
  srv.export = { files: {} };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function ctx(server = srv.url, workspace = 'demo-ws'): Ctx {
  const dir = join(tmp, 'pkg');
  mkdirSync(join(dir, 'environments'), { recursive: true });
  writeFileSync(join(dir, 'environments', 'dev.yaml'), `key: dev\nserver: ${server}\nworkspace: ${workspace}\nlock: open\n`);
  return { dir, home: join(tmp, 'home'), srv };
}

interface Opts { platform?: NodeJS.Platform; env?: Record<string, string>; stdin?: string | Io['stdin']; home?: string; exec?: Exec; keychain?: boolean }
async function wb(argv: string[], opts: Opts = {}): Promise<Run> {
  let out = '';
  let err = '';
  const stdin = typeof opts.stdin === 'object' ? opts.stdin : Readable.from(opts.stdin === undefined ? [] : [opts.stdin]);
  const io: Io = {
    stdout: { write: (s) => ((out += s), true) },
    stderr: { write: (s) => ((err += s), true) },
    stdin,
    env: opts.env ?? {},
    cwd: tmp,
    home: opts.home ?? join(tmp, 'home'),
    platform: opts.platform ?? 'linux',
    keychain: opts.keychain ?? false,
    exec: opts.exec,
  };
  const code = await run(argv, io);
  return { code, out, err };
}

// a key from the environment needs its server pin; the getter reads the fake server's port at use time
const withKey = { WB_API_KEY_DEV: KEY, get WB_SERVER_DEV(): string { return srv.url; } };
const serverFiles = (): Record<string, string> => {
  const files: Record<string, string> = {};
  for (const [p, t] of loadFixture()) if (!p.startsWith('environments/') && !p.startsWith('tests/access/')) files[p] = t;
  return files;
};

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb pull', () => {
  it('pull writes server files and deletes stale managed files, keeps environments/', async () => {
    const c = ctx();
    writeFileSync(join(c.dir, 'wb.yaml'), 'stale\n');
    mkdirSync(join(c.dir, 'forms'), { recursive: true });
    writeFileSync(join(c.dir, 'forms', 'old_form.yaml'), 'key: old_form\n');
    writeFileSync(join(c.dir, 'README.md'), 'mine\n');
    srv.export.files = serverFiles();
    const r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.equal(r.code, 0, r.err);
    const got = readPackageDir(c.dir);
    for (const [p, t] of Object.entries(serverFiles())) assert.equal(got.get(p), t, p);
    assert.equal(existsSync(join(c.dir, 'forms', 'old_form.yaml')), false);
    assert.match(readFileSync(join(c.dir, 'environments', 'dev.yaml'), 'utf8'), /workspace: demo-ws/);
    assert.equal(readFileSync(join(c.dir, 'README.md'), 'utf8'), 'mine\n');
    assert.equal(srv.requests.length, 1);
    assert.equal(srv.requests[0]!.authorization, `Bearer ${KEY}`);
  });

  it('pull twice with no server change writes 0 files', async () => {
    const c = ctx();
    srv.export.files = serverFiles();
    const first = await wb(['pull', '--dir', c.dir, '--json'], { env: withKey });
    assert.equal(JSON.parse(first.out).written, Object.keys(serverFiles()).length);
    const second = await wb(['pull', '--dir', c.dir, '--json'], { env: withKey });
    const j = JSON.parse(second.out);
    assert.deepEqual([second.code, j.written, j.deleted], [0, 0, 0]);
  });

  it('pull refuses every path outside the layout allow-list, writing nothing', async () => {
    const bad = ['../evil.yaml', 'forms/../../evil.yaml', '/tmp/evil.yaml', 'environments/dev.yaml', 'a\\b.yaml', '.github/workflows/x.yml', '.GIT/config', 'Environments/dev.yaml', '.envrc', 'package.json', 'forms/x\u001b.yaml', 'forms/\u0000.yaml'];
    for (const p of bad) {
      const c = ctx();
      srv.export.files = { 'forms/ok.yaml': 'key: ok\n', [p]: 'x: 1\n' };
      const r = await wb(['pull', '--dir', c.dir, '--json'], { env: withKey });
      assert.equal(r.code, 1, p);
      assert.equal(JSON.parse(r.out).error.reason, 'unsafe_path', p);
      assert.equal(existsSync(join(c.dir, 'forms', 'ok.yaml')), false, `nothing written for ${p}`);
      assert.equal(existsSync(join(dirname(c.dir), 'evil.yaml')), false);
      assert.match(readFileSync(join(c.dir, 'environments', 'dev.yaml'), 'utf8'), /workspace: demo-ws/);
      assert.deepEqual(readdirSync(c.dir).sort(), ['environments']);
    }
  });

  it('a __proto__ path in the export is dropped by the schema and nothing named so is written', async () => {
    const c = ctx();
    srv.export.files = { [['__proto__'][0]!]: 'x: 1\n' };
    const r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.deepEqual(readdirSync(c.dir), ['environments']);
    assert.ok(r.code === 0 || r.code === 1);
  });

  it('pull refuses to write access tests: they are local only', async () => {
    const c = ctx();
    srv.export.files = { 'forms/ok.yaml': 'key: ok\n', 'tests/access/x.yaml': 'key: x\n' };
    const r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.equal(r.code, 1);
    assert.match(r.err, /access tests are local/);
    assert.deepEqual(readdirSync(c.dir), ['environments']);
  });

  it('pull refuses an export with paths that differ only in case', async () => {
    const c = ctx();
    srv.export.files = { 'forms/A.yaml': 'key: A\n', 'forms/a.yaml': 'key: a\n' };
    const r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.equal(r.code, 1);
    assert.match(r.err, /differ only in case/);
    assert.equal(existsSync(join(c.dir, 'forms')), false);
  });

  it('pull refuses symbolic links: a linked target, a linked folder, and a directory in the way; victims stay untouched', async () => {
    const victim = join(tmp, 'victim');
    writeFileSync(victim, 'precious\n');
    // 1. the temp-name symlink is harmless: temp names are random and opened exclusively
    let c = ctx();
    mkdirSync(join(c.dir, 'forms'));
    symlinkSync(victim, join(c.dir, 'forms', 'a.yaml.wb-tmp'));
    srv.export.files = { 'forms/a.yaml': 'key: a\n' };
    expectOk(await wb(['pull', '--dir', c.dir], { env: withKey }));
    assert.equal(readFileSync(victim, 'utf8'), 'precious\n');
    // 2. the target itself is a symlink
    rmSync(c.dir, { recursive: true });
    c = ctx();
    mkdirSync(join(c.dir, 'forms'));
    symlinkSync(victim, join(c.dir, 'forms', 'a.yaml'));
    let r = await wb(['pull', '--dir', c.dir, '--json'], { env: withKey });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).error.reason, 'unsafe_path');
    assert.equal(readFileSync(victim, 'utf8'), 'precious\n');
    // 3. a folder of the layout is a symlink onto environments/
    rmSync(c.dir, { recursive: true });
    c = ctx();
    symlinkSync(join(c.dir, 'environments'), join(c.dir, 'workflows'));
    srv.export.files = { 'workflows/x/workflow.yaml': 'key: x\n' };
    r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.equal(r.code, 1);
    assert.deepEqual(readdirSync(join(c.dir, 'environments')), ['dev.yaml']);
    // 4. a directory where a file should go
    rmSync(c.dir, { recursive: true });
    c = ctx();
    mkdirSync(join(c.dir, 'forms', 'a.yaml'), { recursive: true });
    srv.export.files = { 'forms/a.yaml': 'key: a\n' };
    assert.equal((await wb(['pull', '--dir', c.dir], { env: withKey })).code, 1);
  });

  it('pull keeps what the server never exports (access tests, the rename journal) and still deletes exported kinds', async () => {
    const c = ctx();
    mkdirSync(join(c.dir, 'tests', 'access'), { recursive: true });
    mkdirSync(join(c.dir, 'workspace'), { recursive: true });
    mkdirSync(join(c.dir, 'forms'), { recursive: true });
    writeFileSync(join(c.dir, 'tests', 'access', 'mine.yaml'), 'key: mine\n');
    const journal = 'renames:\n  - kind: column\n    from: t.a\n    to: t.b\n';
    writeFileSync(join(c.dir, 'workspace', 'renames.yaml'), journal);
    writeFileSync(join(c.dir, 'forms', 'old.yaml'), 'key: old\n');
    // the export carries an empty journal and no access tests
    srv.export.files = { 'wb.yaml': 'name: x\nformatVersion: 1\nminPlatformVersion: "1.0.0"\n', 'workspace/renames.yaml': 'renames: []\n' };
    const r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(c.dir, 'tests', 'access', 'mine.yaml'), 'utf8'), 'key: mine\n');
    assert.equal(readFileSync(join(c.dir, 'workspace', 'renames.yaml'), 'utf8'), journal);
    assert.equal(existsSync(join(c.dir, 'forms', 'old.yaml')), false);
    // and without a journal in the export at all it is still kept
    srv.export.files = { 'wb.yaml': 'name: x\nformatVersion: 1\nminPlatformVersion: "1.0.0"\n' };
    expectOk(await wb(['pull', '--dir', c.dir], { env: withKey }));
    assert.equal(readFileSync(join(c.dir, 'workspace', 'renames.yaml'), 'utf8'), journal);
  });

  it('pull merges the server rename journal into the local one: local entries first, server entries appended once', async () => {
    const c = ctx();
    mkdirSync(join(c.dir, 'workspace'), { recursive: true });
    writeFileSync(join(c.dir, 'workspace', 'renames.yaml'), 'renames:\n  - kind: column\n    from: t.a\n    to: t.b\n');
    srv.export.files = { 'workspace/renames.yaml': 'renames:\n  - kind: column\n    from: t.a\n    to: t.b\n  - kind: table\n    from: old_t\n    to: new_t\n' };
    expectOk(await wb(['pull', '--dir', c.dir], { env: withKey }));
    const text = readFileSync(join(c.dir, 'workspace', 'renames.yaml'), 'utf8');
    assert.deepEqual(text.match(/from: \S+/g), ['from: t.a', 'from: old_t']);
    const again = await wb(['pull', '--dir', c.dir, '--json'], { env: withKey });
    assert.equal(JSON.parse(again.out).written, 0);
    assert.equal(readFileSync(join(c.dir, 'workspace', 'renames.yaml'), 'utf8'), text);
  });

  it('pull prints the omitted list (kind, key, reason) in the table and under --json', async () => {
    const c = ctx();
    srv.export.files = serverFiles();
    srv.export.omitted = [{ kind: 'workflow', key: 'draft_flow', reason: 'unpublished' }];
    const human = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.match(human.out, /workflow\s+draft_flow\s+unpublished/);
    const json = JSON.parse((await wb(['pull', '--dir', c.dir, '--json'], { env: withKey })).out);
    assert.deepEqual(json.omitted, [{ kind: 'workflow', key: 'draft_flow', reason: 'unpublished' }]);
  });

  it('pull accepts --adopt and rejects an export that fails the schema with exit 1', async () => {
    const c = ctx();
    srv.export.files = serverFiles();
    expectOk(await wb(['pull', '--adopt', '--dir', c.dir], { env: withKey }));
    srv.export.raw = { files: 'nope' };
    const r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.equal(r.code, 1);
    assert.match(r.err, /does not understand/);
  });

  it('non-2xx server responses exit 1 with a reason and a clear message, never echoing the key', async () => {
    const c = ctx();
    const wrong = `wb_test_${'c'.repeat(10)}_${'d'.repeat(52)}`;
    for (const json of [false, true]) {
      const r = await wb(['pull', '--dir', c.dir, ...(json ? ['--json'] : [])], { env: { ...withKey, WB_API_KEY_DEV: wrong } });
      assert.equal(r.code, 1);
      assert.match(r.out + r.err, /401/);
      assert.match(r.out + r.err, /request signing, which wb does not support yet/);
      assert.doesNotMatch(r.out + r.err, new RegExp(wrong));
      if (json) assert.equal(JSON.parse(r.out).error.reason, 'auth_refused');
    }
    // a server that reflects the key in its message is redacted
    srv.fail = { status: 500, message: `boom ${KEY}` };
    for (const json of [false, true]) {
      const r = await wb(['pull', '--dir', c.dir, ...(json ? ['--json'] : [])], { env: withKey });
      assert.equal(r.code, 1);
      assert.match(r.out + r.err, /500/);
      assert.doesNotMatch(r.out + r.err, new RegExp(KEY));
      if (json) assert.equal(JSON.parse(r.out).error.reason, 'server_error');
    }
  });

  it('text from the server is printed without terminal escapes or line breaks', async () => {
    const c = ctx();
    srv.fail = { status: 500, message: '\u001b[31mred\u001b[0m\nsecond line' };
    const r = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.doesNotMatch(r.err, /\u001b/);
    assert.match(r.err, /red.*second line/);
    srv.fail = null;
    srv.export.files = serverFiles();
    srv.export.omitted = [{ kind: 'workflow', key: 'a\u001b[2Jb', reason: 'unpublished' }];
    const ok = await wb(['pull', '--dir', c.dir], { env: withKey });
    assert.doesNotMatch(ok.out, /\u001b/);
  });

  it('pull refuses to follow a redirect with the key (exit 1, one request)', async () => {
    const c = ctx();
    srv.redirect = `${srv.url}/elsewhere`;
    const r = await wb(['pull', '--dir', c.dir, '--json'], { env: withKey });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).error.reason, 'protocol');
    assert.equal(srv.requests.length, 1);
  });

  it('a workspace that could change the endpoint is refused before any request', async () => {
    for (const ws of ['..', '.', 'a/b', '%2e%2e']) {
      const c = ctx(srv.url, JSON.stringify(ws));
      const r = await wb(['pull', '--dir', c.dir], { env: withKey });
      assert.equal(r.code, 1, ws);
      rmSync(c.dir, { recursive: true });
    }
    assert.equal(srv.requests.length, 0);
  });

  it('the export is capped in file count', () => {
    const files = new Map(Array.from({ length: 20_001 }, (_, i) => [`forms/f${i}.yaml`, 'k: 1\n'] as const));
    assert.throws(() => validateExport(files), (e: unknown) => e instanceof CliError && /files/.test(e.message));
  });

  it('pull without any key exits 1 and points at wb login, before any network call', async () => {
    const c = ctx();
    const r = await wb(['pull', '--dir', c.dir]);
    assert.equal(r.code, 1);
    assert.match(r.err, /wb login --env dev/);
    assert.equal(srv.requests.length, 0);
  });
});

describe('[platform] wb lint', () => {
  it('lint exits 1 on unresolved_ref and prints the file path', async () => {
    const dir = join(tmp, 'lintpkg');
    for (const [p, t] of loadFixture()) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), p === 'forms/receive_form.yaml' ? t.replace('column: odometer_out', 'column: odometer_missing') : t);
    }
    const r = await wb(['lint', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.out, /forms\/receive_form\.yaml/);
    assert.match(r.out, /unresolved_ref/);
  });

  it('lint exits 0 on the clean fixture and prints a JSON findings list under --json', async () => {
    const dir = join(tmp, 'okpkg');
    for (const [p, t] of loadFixture()) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
    const r = await wb(['lint', '--dir', dir, '--json']);
    expectOk(r);
    assert.deepEqual(JSON.parse(r.out).findings, []);
  });

  it('lint reports a secret-like literal by path and never prints the value', async () => {
    const dir = join(tmp, 'secpkg');
    for (const [p, t] of loadFixture()) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
    const fakeSecret = `sk_${'q7Zx'.repeat(8)}`;
    mkdirSync(join(dir, 'connectors', 'leak'), { recursive: true });
    writeFileSync(join(dir, 'connectors', 'leak', 'connector.yaml'), `key: leak\nname: Leak\nbase_url: https://api.example.test\nauth:\n  type: bearer\n  token: ${fakeSecret}\n`);
    const r = await wb(['lint', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.out, /connectors\/leak\/connector\.yaml/);
    assert.doesNotMatch(r.out + r.err, new RegExp(fakeSecret));
  });
});

describe('[platform] wb lint options', () => {
  const write = (dir: string, files: Map<string, string>): void => {
    for (const [p, t] of files) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
  };

  it('--strict turns warnings into exit 2; without it they pass', async () => {
    const dir = join(tmp, 'warnpkg');
    const m = withLateFeeUses(structuredClone(parsePackage(loadFixture()).model));
    m.tables.car_handovers!.table.columns.find((c) => c.calc)!.calc!.pin = 3;
    write(dir, renderPackage(m));
    const plain = await wb(['lint', '--dir', dir]);
    expectOk(plain);
    assert.match(plain.out, /pinned_rule_version/);
    const strict = await wb(['lint', '--dir', dir, '--strict', '--json']);
    assert.equal(strict.code, 2);
    assert.equal(JSON.parse(strict.out).error.reason, 'lint');
  });

  it('a README.md inside a layout folder is not an unknown file', async () => {
    const dir = join(tmp, 'readmepkg');
    write(dir, loadFixture());
    writeFileSync(join(dir, 'forms', 'README.md'), 'notes\n');
    expectOk(await wb(['lint', '--dir', dir]));
    writeFileSync(join(dir, 'forms', 'stray.txt'), 'x\n');
    const r = await wb(['lint', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.out, /forms\/stray\.txt/);
  });
});

describe('[platform] wb login', () => {
  it('login never echoes the key and never writes it to stdout or stderr; the key is stored with the server origin', async () => {
    const c = ctx();
    const r = await wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: `${KEY}\n` });
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out, new RegExp(KEY));
    assert.doesNotMatch(r.err, new RegExp(KEY));
    assert.match(r.err, /warning: .*0600/);
    const file = join(c.home, '.config', 'wb', 'credentials.json');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).dev, { key: KEY, origin: srv.url });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    // and the stored key is what pull then uses
    srv.export.files = serverFiles();
    expectOk(await wb(['pull', '--dir', c.dir]));
  });

  it('login on a terminal reads raw-mode input without echoing, and restores the terminal', async () => {
    const c = ctx();
    const modes: boolean[] = [];
    const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => void modes.push(on) });
    const done = wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: tty });
    setImmediate(() => tty.write(`${KEY.slice(0, 20)}x\u007f${KEY.slice(20)}\r`));
    const r = await done;
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(modes, [true, false]);
    assert.doesNotMatch(r.out + r.err, new RegExp(KEY.slice(5, 40)));
    assert.equal(JSON.parse(readFileSync(join(c.home, '.config', 'wb', 'credentials.json'), 'utf8')).dev.key, KEY);
  });

  it('login strips bracketed-paste markers from a pasted key', async () => {
    const c = ctx();
    const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
    const done = wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: tty });
    setImmediate(() => tty.write(`\u001b[200~${KEY}\u001b[201~\r`));
    const r = await done;
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(readFileSync(join(c.home, '.config', 'wb', 'credentials.json'), 'utf8')).dev.key, KEY);
  });

  it('login refuses a value that is not a key, without echoing it', async () => {
    const c = ctx();
    const r = await wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: 'hunter2-not-a-key\n' });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out + r.err, /hunter2/);
    assert.equal(existsSync(join(c.home, '.config', 'wb', 'credentials.json')), false);
  });

  it('login hands the key to the OS keychain tool on stdin, never in its arguments, and drops a stale file entry', async () => {
    const c = ctx();
    const calls: { cmd: string; args: string[]; input?: string }[] = [];
    let stored = '';
    const exec: Exec = (cmd, args, input) => {
      calls.push({ cmd, args, input });
      if (args[0] === 'store') stored = input ?? '';
      return args[0] === 'lookup' ? { ok: stored !== '', out: stored } : { ok: true, out: '' };
    };
    mkdirSync(join(c.home, '.config', 'wb'), { recursive: true, mode: 0o755 });
    writeFileSync(join(c.home, '.config', 'wb', 'credentials.json'), JSON.stringify({ dev: { key: KEY, origin: srv.url } }));
    const r = await wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: `${KEY}\n`, keychain: true, exec });
    assert.equal(r.code, 0, r.err);
    assert.equal(calls.length, 2, 'store, then read back');
    assert.equal(calls[0]!.cmd, 'secret-tool');
    assert.ok(calls.every((x) => x.args.every((a) => !a.includes(KEY.slice(10)))), 'no key in argv');
    assert.ok(!(calls[0]!.input ?? '').includes(KEY), 'stored value is encoded');
    assert.equal(JSON.parse(readFileSync(join(c.home, '.config', 'wb', 'credentials.json'), 'utf8')).dev, undefined);
    assert.equal(statSync(join(c.home, '.config', 'wb')).mode & 0o777, 0o700);
    srv.export.files = serverFiles();
    expectOk(await wb(['pull', '--dir', c.dir], { keychain: true, exec }));
  });

  it('a file-store key is used with a warning when the keychain has nothing, never silently', async () => {
    const c = ctx();
    mkdirSync(join(c.home, '.config', 'wb'), { recursive: true });
    writeFileSync(join(c.home, '.config', 'wb', 'credentials.json'), JSON.stringify({ dev: { key: KEY, origin: srv.url } }));
    srv.export.files = serverFiles();
    const r = await wb(['pull', '--dir', c.dir], { keychain: true, exec: () => ({ ok: false, out: '' }) });
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /warning: .*keychain/);
  });

  it('a key is bound to the server it was stored for: another origin is refused before any request', async () => {
    const c = ctx();
    expectOk(await wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: `${KEY}\n` }));
    writeFileSync(join(c.dir, 'environments', 'dev.yaml'), 'key: dev\nserver: https://other.example.test\nworkspace: demo-ws\nlock: open\n');
    const r = await wb(['pull', '--dir', c.dir, '--json']);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).error.reason, 'credentials');
    assert.match(r.out, /was stored for/);
    assert.equal(srv.requests.length, 0);
  });

  it('a key from WB_API_KEY_<ENV> is refused unless WB_SERVER_<ENV> is set to the environment origin', async () => {
    const c = ctx();
    srv.export.files = serverFiles();
    const none = await wb(['pull', '--dir', c.dir, '--json'], { env: { WB_API_KEY_DEV: KEY } });
    assert.equal(none.code, 1);
    assert.equal(JSON.parse(none.out).error.reason, 'credentials');
    assert.match(none.out, /WB_SERVER_DEV/);
    assert.doesNotMatch(none.out + none.err, new RegExp(KEY.slice(8, 40)));
    const other = await wb(['pull', '--dir', c.dir, '--json'], { env: { WB_API_KEY_DEV: KEY, WB_SERVER_DEV: 'https://other.example.test' } });
    assert.equal(other.code, 1);
    assert.equal(srv.requests.length, 0, 'no network call');
    expectOk(await wb(['pull', '--dir', c.dir], { env: { WB_API_KEY_DEV: KEY, WB_SERVER_DEV: srv.url } }));
  });

  it('pull keeps a local file that differs from a server path only in case, and warns with both paths', async () => {
    const c = ctx();
    mkdirSync(join(c.dir, 'forms'), { recursive: true });
    writeFileSync(join(c.dir, 'forms', 'Foo.yaml'), 'key: Foo\n');
    srv.export.files = { 'forms/foo.yaml': 'key: foo\n' };
    const r = await wb(['pull', '--dir', c.dir, '--json'], { env: { ...withKey, WB_SERVER_DEV: srv.url } });
    assert.equal(r.code, 0, r.err);
    // not unlinked (on a case-insensitive disk Foo.yaml and foo.yaml are one entry that the write just replaced; this Linux disk
    // is case-sensitive, so the two exist side by side and the fake of an insensitive disk is not possible without an fs layer)
    assert.equal(readFileSync(join(c.dir, 'forms', 'Foo.yaml'), 'utf8'), 'key: Foo\n');
    assert.equal(readFileSync(join(c.dir, 'forms', 'foo.yaml'), 'utf8'), 'key: foo\n');
    const j = JSON.parse(r.out);
    assert.equal(j.deleted, 0);
    assert.deepEqual(j.caseKept, [['forms/Foo.yaml', 'forms/foo.yaml']]);
    assert.match((await wb(['pull', '--dir', c.dir], { env: { ...withKey, WB_SERVER_DEV: srv.url } })).err, /warning: .*forms\/Foo\.yaml.*forms\/foo\.yaml/);
  });

  it('pull keeps the local files of items the server lists as omitted, and prints them', async () => {
    const c = ctx();
    mkdirSync(join(c.dir, 'workflows', 'draft_flow'), { recursive: true });
    mkdirSync(join(c.dir, 'forms'), { recursive: true });
    writeFileSync(join(c.dir, 'workflows', 'draft_flow', 'workflow.yaml'), 'key: draft_flow\n');
    writeFileSync(join(c.dir, 'forms', 'gone.yaml'), 'key: gone\n');
    srv.export.files = { 'wb.yaml': 'name: x\nformatVersion: 1\nminPlatformVersion: "1.0.0"\n' };
    srv.export.omitted = [{ kind: 'workflow', key: 'draft_flow', reason: 'depends_on_omitted' }];
    const r = await wb(['pull', '--dir', c.dir, '--json'], { env: { ...withKey, WB_SERVER_DEV: srv.url } });
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(join(c.dir, 'workflows', 'draft_flow', 'workflow.yaml')), true);
    assert.equal(existsSync(join(c.dir, 'forms', 'gone.yaml')), false);
    assert.deepEqual(JSON.parse(r.out).keptOmitted, ['workflows/draft_flow/workflow.yaml']);
  });

  it('pull never replaces or deletes a local full file with a draft-only stub: it keeps it, warns and reports it; a stub over nothing or over a stub is written', async () => {
    const c = ctx();
    mkdirSync(join(c.dir, 'workflows', 'draft_flow', 'transitions'), { recursive: true });
    mkdirSync(join(c.dir, 'forms'), { recursive: true });
    const full = 'format: wb.workflow\nformatVersion: 2\nworkflow:\n  key: draft_flow\n  name: Local work\n';
    writeFileSync(join(c.dir, 'workflows', 'draft_flow', 'workflow.yaml'), full);
    writeFileSync(join(c.dir, 'workflows', 'draft_flow', 'transitions', 't.yaml'), 'key: t\n');
    writeFileSync(join(c.dir, 'forms', 'old_stub.yaml'), renderYaml(draftStub.form({ key: 'old_stub', name: 'Old name' }), FIELD_ORDER.form));
    // what the real server sends: stubs in the files, no omitted entry for them
    srv.export.files = {
      'wb.yaml': 'name: x\nformatVersion: 1\nminPlatformVersion: "1.0.0"\n',
      'workflows/draft_flow/workflow.yaml': renderYaml(draftStub.workflow({ key: 'draft_flow', name: 'Draft flow' }).workflow, FIELD_ORDER.workflow),
      'forms/old_stub.yaml': renderYaml(draftStub.form({ key: 'old_stub', name: 'New name' }), FIELD_ORDER.form),
      'forms/fresh.yaml': renderYaml(draftStub.form({ key: 'fresh', name: 'Fresh' }), FIELD_ORDER.form),
    };
    srv.export.omitted = [];
    const r = await wb(['pull', '--dir', c.dir, '--json'], { env: { ...withKey, WB_SERVER_DEV: srv.url } });
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(c.dir, 'workflows', 'draft_flow', 'workflow.yaml'), 'utf8'), full);
    assert.equal(existsSync(join(c.dir, 'workflows', 'draft_flow', 'transitions', 't.yaml')), true);
    assert.match(readFileSync(join(c.dir, 'forms', 'old_stub.yaml'), 'utf8'), /New name/);
    assert.match(readFileSync(join(c.dir, 'forms', 'fresh.yaml'), 'utf8'), /status: draft-only/);
    const j = JSON.parse(r.out);
    assert.deepEqual(j.keptOmitted.sort(), ['workflows/draft_flow/transitions/t.yaml', 'workflows/draft_flow/workflow.yaml']);
    assert.match((await wb(['pull', '--dir', c.dir], { env: { ...withKey, WB_SERVER_DEV: srv.url } })).err, /warning: .*workflow draft_flow.*no published version.*kept/);
  });

  it('WB_SERVER_<ENV> pins the server a CI key may be sent to', async () => {
    const c = ctx();
    srv.export.files = serverFiles();
    const bad = await wb(['pull', '--dir', c.dir], { env: { ...withKey, WB_SERVER_DEV: 'https://other.example.test' } });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /pinned/);
    assert.equal(srv.requests.length, 0);
    expectOk(await wb(['pull', '--dir', c.dir], { env: { ...withKey, WB_SERVER_DEV: srv.url } }));
  });

  it('environment names that would share a variable are refused for credentials', async () => {
    assert.equal(keyVar('dev_x'), 'WB_API_KEY_DEV_X');
    for (const n of ['dev-x', 'Dev_X', 'DEV_X']) assert.throws(() => keyVar(n), CliError);
    const c = ctx();
    assert.equal((await wb(['login', '--env', 'dev-x', '--dir', c.dir], { stdin: `${KEY}\n` })).code, 1);
  });

  it('the key is not accepted as an argument anywhere, and no argument text is echoed', async () => {
    const c = ctx();
    const part = KEY.slice(8, 40);
    const cases = [
      ['login', '--env', 'dev', '--dir', c.dir, '--key', KEY],
      ['login', '--env', 'dev', '--dir', c.dir, `--key=${KEY}`],
      ['pull', '--dir', c.dir, '--key', KEY],
      ['login', '--env', 'dev', '--dir', c.dir, KEY],
      ['pull', '--dir', c.dir, KEY],
      ['pull', '--dir', c.dir, '--', KEY],
      [KEY],
      ['pull', '--dir', c.dir, `--env=${KEY}`],
      ['pull', '--dir', c.dir, '--env', KEY],
      ['pull', '--dir', c.dir, `--${KEY}`],
      ['pull', '--dir', c.dir, `-${KEY}`],
      ['pull', '--dir', KEY],
      ['lint', '--dir', c.dir, KEY.slice(0, 30)],
    ];
    for (const argv of cases) {
      for (const json of [false, true]) {
        const r = await wb(json ? [...argv, '--json'] : argv, { stdin: '', env: withKey });
        assert.equal(r.code, 1, argv.join(' '));
        assert.doesNotMatch(r.out + r.err, new RegExp(part), argv.join(' '));
        assert.doesNotMatch(r.out + r.err, /wb_test/, argv.join(' '));
      }
    }
    const flag = await wb(['pull', '--dir', c.dir, '--key', KEY], { env: withKey });
    assert.match(flag.err, /unknown option --key/);
    assert.equal(srv.requests.length, 0);
  });
});

describe('[platform] macOS keychain', () => {
  const CRAFTED = `https://a'b"c.example`;
  /** A fake `security`: `-i` takes `add-generic-password ... -w <value>` on stdin; find returns what was stored. */
  const mac = (opts: { failRead?: boolean; lie?: boolean } = {}): { exec: Exec; calls: { args: string[]; input?: string }[]; stored: () => string } => {
    const calls: { args: string[]; input?: string }[] = [];
    let stored = '';
    const exec: Exec = (_cmd, args, input) => {
      calls.push({ args, input });
      if (args[0] === '-i') {
        stored = /-w (\S+)\n$/.exec(input ?? '')?.[1] ?? '';
        return { ok: true, out: '' };
      }
      if (opts.failRead) return { ok: false, out: '' };
      return { ok: true, out: opts.lie ? 'something-else' : stored };
    };
    return { exec, calls, stored: () => stored };
  };
  const seedFile = (home: string, origin: string): string => {
    const f = join(home, '.config', 'wb', 'credentials.json');
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ dev: { key: `wb_test_${'e'.repeat(10)}_${'f'.repeat(52)}`, origin } }));
    return f;
  };

  it('login sends an encoded value without quote characters, never the key in argv, and drops the file copy only after a matching read-back', async () => {
    const c = ctx(CRAFTED);
    const f = seedFile(c.home, CRAFTED);
    const m = mac();
    const r = await wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: `${KEY}\n`, keychain: true, exec: m.exec, platform: 'darwin' });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(m.calls.map((x) => x.args[0]), ['-i', 'find-generic-password']);
    assert.ok(m.calls.every((x) => x.args.every((a) => !a.includes(KEY.slice(10)))));
    assert.match(m.calls[0]!.input ?? '', /^add-generic-password -U -s wb-cli -a "dev" -w [A-Za-z0-9_-]+\n$/);
    assert.ok(!(m.calls[0]!.input ?? '').includes(KEY.slice(10)));
    assert.equal(JSON.parse(readFileSync(f, 'utf8')).dev, undefined);
    // a crafted origin with quotes round-trips through the keychain
    const io = { stdout: { write: () => true }, stderr: { write: () => true }, stdin: Readable.from([]), env: {}, cwd: tmp, home: c.home, platform: 'darwin', keychain: true, exec: m.exec } as Io;
    assert.deepEqual(loadKey(io, 'dev', new URL(CRAFTED).origin), { key: KEY, warning: undefined });
  });

  it('login keeps the file copy and warns when the read-back fails or does not match', async () => {
    for (const bad of [{ failRead: true }, { lie: true }]) {
      const c = ctx();
      rmSync(c.home, { recursive: true, force: true });
      const f = seedFile(c.home, srv.url);
      const m = mac(bad);
      const r = await wb(['login', '--env', 'dev', '--dir', c.dir], { stdin: `${KEY}\n`, keychain: true, exec: m.exec, platform: 'darwin' });
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, /warning: .*(keychain|verif)/);
      assert.equal(JSON.parse(readFileSync(f, 'utf8')).dev.key, KEY, 'the key is in the file, not lost');
      assert.doesNotMatch(r.out + r.err, new RegExp(KEY));
      rmSync(c.dir, { recursive: true });
    }
  });
});

describe('[platform] wb argument handling', () => {
  it('unknown flags exit 1 before any network call, with a key and an environment file in place', async () => {
    const c = ctx();
    for (const argv of [['pull', '--dir', c.dir, '--bogus'], ['pull', '--dir', c.dir, '-x'], ['lint', '--dir', c.dir, '--env', 'dev'], ['login', '--dir', c.dir, '--env', 'dev', '--adopt'], ['frobnicate']]) {
      const r = await wb(argv, { env: withKey });
      assert.equal(r.code, 1, argv.join(' '));
      assert.match(r.err, /unknown|Unknown|unexpected/i);
    }
    assert.equal(srv.requests.length, 0);
    assert.equal(readdirSync(c.dir).join(), 'environments');
  });

  it('init writes the package skeleton, a lint of the result is clean, and it will not overwrite', async () => {
    const dir = join(tmp, 'fresh');
    const r = await wb(['init', dir, '--server', srv.url, '--workspace', 'demo-ws']);
    assert.equal(r.code, 0, r.err);
    expectOk(await wb(['lint', '--dir', dir]));
    assert.equal((await wb(['init', dir])).code, 1);
    expectOk(await wb(['init', dir, '--force']));
  });

  it('the API key is sent only over https or http to localhost', async () => {
    const c = ctx('http://remote.example.test');
    const r = await wb(['pull', '--dir', c.dir], { env: { ...withKey, WB_SERVER_DEV: 'http://remote.example.test' } });
    assert.equal(r.code, 1);
    assert.match(r.err, /https/);
  });

  it('local file errors print the code and path, never more', async () => {
    const c = ctx();
    const r = await wb(['lint', '--dir', join(tmp, 'missing'), '--json']);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).error.reason, 'config');
    assert.match(r.out, /missing/);
    const ro = await wb(['pull', '--dir', join(tmp, 'nope')], { env: withKey });
    assert.equal(ro.code, 1);
    assert.match(ro.err, /ENOENT/);
    void c;
  });
});

describe('[platform] ConfigClient jobs', () => {
  // The job resource shape is an assumption (see client.ts): { status: pending|running|done|failed, result?, error? }.
  const client = (): ConfigClient => new ConfigClient({ name: 'dev', serverUrl: srv.url, workspace: 'demo-ws', mode: 'open', values: {}, secretNames: [], schedules: { run: [] }, allowedHosts: null, mocks: null }, KEY);

  it('waitJob polls until done and validates the result', async () => {
    srv.jobs = [{ status: 'pending' }, { status: 'running' }, { status: 'done', result: { n: 1 } }];
    const v = await client().waitJob('job', 1, { parse: (x) => (x as { n: number }).n });
    assert.equal(v, 1);
    srv.requests.length = 0;
    srv.jobs = [{ status: 'done', result: 'bad' }];
    await assert.rejects(client().waitJob('job', 1, { parse: () => { throw new CliError(1, 'bad result', 'protocol'); } }), /bad result/);
  });

  it('waitJob rejects an unknown job shape, a failed job, and gives up at the deadline', async () => {
    srv.jobs = [{ status: 'weird' }];
    await assert.rejects(client().waitJob('job', 1), /shape/);
    srv.requests.length = 0;
    srv.jobs = [{ status: 'failed', error: 'nope' }];
    await assert.rejects(client().waitJob('job', 1), /job failed: nope/);
    srv.requests.length = 0;
    srv.jobs = [{ status: 'pending' }];
    await assert.rejects(client().waitJob('job', 5, { timeoutMs: 40 }), /deadline/);
  });
});
