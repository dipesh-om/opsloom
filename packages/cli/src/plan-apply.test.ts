import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { diffPackages, parsePackage } from '@wb/config-format';
import { loadFixture } from '../../config-format/src/__fixtures__/load.ts';
import { readPackageDir } from './fs-package.ts';
import type { Io } from './io.ts';
import { run } from './main.ts';
import { startTestServer, type TestServer } from './test-server.ts';

// Fictional key, built at run time (the shape the server issues, obviously fake).
const KEY = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;
const PLAN_ID = '00000000-0000-4000-8000-000000000001';

let srv: TestServer;
let tmp: string;
let dir: string;
before(async () => {
  srv = await startTestServer(KEY);
});
after(async () => {
  await srv.close();
});
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-cli-plan-'));
  dir = join(tmp, 'pkg');
  srv.requests.length = 0;
  for (const [p, t] of loadFixture()) if (!p.startsWith('tests/access/')) put(p, t);
  put('environments/dev.yaml', `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: open\n`);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function put(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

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

const planDto = (over: Record<string, unknown> = {}): unknown => ({
  id: PLAN_ID,
  status: 'ready',
  changes: [{ op: 'add', id: 'table:cars', kind: 'table', key: 'cars' }],
  findings: [],
  blocked: false,
  reportMarkdown: '# Plan\n',
  targetHash: 'h',
  expiresAt: '2030-01-01T00:00:00.000Z',
  ...over,
});
const finding = (verdict: 'blocks' | 'warns', code: string): unknown => ({ check: 'x', verdict, objectId: 'table:cars', code, message: 'm' });
const deployment = (warnings: unknown[] = []): unknown => ({ id: 'd1', planId: PLAN_ID, commit: null, environment: 'dev', actorKind: 'api_key', startedAt: 't', finishedAt: 't', result: 'applied', verify: null, watch: null, warnings, webhooks: [] });

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb plan', () => {
  it('plan prints plan id and exit 1 when blocked, exit 2 on warnings with --strict', async () => {
    srv.plan = planDto();
    const ok = await wb(['plan', '--env', 'dev', '--dir', dir, '--strict']);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, new RegExp(PLAN_ID));
    const sent = JSON.parse(srv.requests.find((r) => r.method === 'POST')!.body!) as { files: Record<string, string>; environment: { name: string } };
    assert.equal(sent.environment.name, 'dev');
    assert.ok(Object.keys(sent.files).length > 0);
    assert.ok(!Object.keys(sent.files).some((p) => p.startsWith('environments/')), 'environment files stay local');

    srv.plan = planDto({ findings: [finding('warns', 'schedule_paused')] });
    expectOk(await wb(['plan', '--env', 'dev', '--dir', dir]));
    const strict = await wb(['plan', '--env', 'dev', '--dir', dir, '--strict']);
    assert.equal(strict.code, 2);
    assert.match(strict.out, /schedule_paused/);

    srv.plan = planDto({ blocked: true, findings: [finding('blocks', 'platform_too_old')] });
    const blocked = await wb(['plan', '--env', 'dev', '--dir', dir]);
    assert.equal(blocked.code, 1);
    assert.match(blocked.out, new RegExp(PLAN_ID));
  });

  it('polls a running plan and writes the report with --out', async () => {
    srv.plan = planDto({ status: 'running' });
    setTimeout(() => (srv.plan = planDto()), 30);
    const r = await wb(['plan', '--env', 'dev', '--dir', dir, '--out', 'plan.md']);
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(tmp, 'plan.md'), 'utf8'), '# Plan\n');
  });

  it('a failed plan is exit 1 with no values', async () => {
    srv.plan = planDto({ status: 'failed' });
    const r = await wb(['plan', '--env', 'dev', '--dir', dir, '--json']);
    assert.equal(r.code, 1);
    assert.equal((JSON.parse(r.out) as { ok: boolean }).ok, false);
  });
});

describe('[platform] wb apply', () => {
  it('applies by plan id with --accept and --commit, and exit 2 on warnings with --strict', async () => {
    srv.deployment = deployment([{ code: 'schedule_paused', key: 'nightly' }]);
    const r = await wb(['apply', '--env', 'dev', '--dir', dir, '--plan', PLAN_ID, '--accept', 'drift', '--accept', 'unmanaged', '--commit', 'abc123', '--strict']);
    assert.equal(r.code, 2, r.err);
    assert.match(r.out, /schedule_paused/);
    const body = JSON.parse(srv.requests.find((x) => x.url.endsWith('/deployments'))!.body!) as Record<string, unknown>;
    assert.deepEqual(body, { planId: PLAN_ID, accept: ['drift', 'unmanaged'], commit: 'abc123' });
    expectOk(await wb(['apply', '--env', 'dev', '--dir', dir, '--plan', PLAN_ID]));
  });

  it('plan-and-apply in one call: a push that needs approval is exit 1 and names the plan', async () => {
    srv.push = { plan: planDto(), deployment: null, needs: 'approval' };
    const r = await wb(['apply', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`--plan ${PLAN_ID}`));
    srv.push = { plan: planDto(), deployment: deployment(), needs: null };
    expectOk(await wb(['apply', '--env', 'dev', '--dir', dir]));
  });

  it('a server refusal is exit 1', async () => {
    srv.fail = { status: 409, message: 'plan_stale' };
    try {
      assert.equal((await wb(['apply', '--env', 'dev', '--dir', dir, '--plan', PLAN_ID])).code, 1);
    } finally {
      srv.fail = null;
    }
  });
});

describe('[platform] wb diff and pull --adopt', () => {
  it('diff asks the server (placeholders and schedules are its to resolve) and lists what it answers', async () => {
    srv.diff = { changes: [{ op: 'add', id: 'table:cars', kind: 'table', key: 'cars' }] };
    const r = await wb(['diff', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /add\s+table\s+cars/);
    const posts = srv.requests.filter((x) => x.method === 'POST');
    assert.deepEqual(posts.map((x) => x.url.split('/config/')[1]), ['diff']);
    const sent = JSON.parse(posts[0]!.body!) as { files: Record<string, string>; environment: { name: string; values: Record<string, string> } };
    assert.ok(Object.keys(sent.files).length > 0 && !Object.keys(sent.files).some((p) => p.startsWith('environments/')));
    assert.equal(sent.environment.name, 'dev');
    srv.diff = { changes: [] };
    assert.match((await wb(['diff', '--env', 'dev', '--dir', dir])).out, /No changes/);
    srv.diff = { nope: true };
    assert.equal((await wb(['diff', '--env', 'dev', '--dir', dir])).code, 1);
    srv.diff = { changes: [] };
  });

  it('--adopt writes only the objects the files lack and changes nothing else', async () => {
    const all = new Map(loadFixture());
    const files = Object.fromEntries([...all].filter(([p]) => !p.startsWith('tests/access/') && !p.startsWith('environments/')));
    const gone = 'forms/' + [...all.keys()].find((p) => p.startsWith('forms/'))!.slice('forms/'.length);
    const keep = readFileSync(join(dir, 'wb.yaml'), 'utf8');
    rmSync(join(dir, gone));
    put('wb.yaml', keep.replace(/\n$/, '\n'));
    srv.export = { files };
    const before = readFileSync(join(dir, 'wb.yaml'), 'utf8');
    const r = await wb(['pull', '--env', 'dev', '--dir', dir, '--adopt']);
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(dir, gone)), 'the missing form is written');
    assert.equal(readFileSync(join(dir, 'wb.yaml'), 'utf8'), before);
  });

  const exportOf = (): Record<string, string> => Object.fromEntries([...loadFixture()].filter(([p]) => !p.startsWith('tests/access/') && !p.startsWith('environments/')));
  const removes = (): string[] => diffPackages(parsePackage(new Map(Object.entries(exportOf()))).model, parsePackage(readPackageDir(dir)).model, { appliedRenames: new Set(), omitted: [] }).filter((c) => c.op === 'remove').map((c) => c.id);

  it('--adopt of a config table brings its rows file, so the next plan has no remove rows', async () => {
    rmSync(join(dir, 'tables/fee_schemes/table.yaml'));
    rmSync(join(dir, 'tables/fee_schemes/access.yaml'));
    rmSync(join(dir, 'tables/fee_schemes/rows.yaml'));
    srv.export = { files: exportOf() };
    assert.ok(removes().includes('rows:fee_schemes'), 'the files lack the rows before adopt');
    const r = await wb(['pull', '--env', 'dev', '--dir', dir, '--adopt']);
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(dir, 'tables/fee_schemes/rows.yaml')), 'the rows file is written with its table');
    assert.deepEqual(removes(), []);
  });

  it('--adopt of rows alone (table already in the files) and of a role', async () => {
    rmSync(join(dir, 'tables/fee_schemes/rows.yaml'));
    rmSync(join(dir, 'workspace/roles/driver.yaml'));
    srv.export = { files: exportOf() };
    assert.deepEqual(removes().sort(), ['role:driver', 'rows:fee_schemes']);
    const r = await wb(['pull', '--env', 'dev', '--dir', dir, '--adopt']);
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(dir, 'tables/fee_schemes/rows.yaml')) && existsSync(join(dir, 'workspace/roles/driver.yaml')));
    assert.deepEqual(removes(), []);
  });

  it('--adopt never overwrites a local file, even one on the path of an adopted object', async () => {
    // the workflow file is gone but a transition of it is still here, edited: the workflow is adopted, that transition file is not touched
    rmSync(join(dir, 'workflows/car_handover/workflow.yaml'));
    const mine = '# my local edit, not the workspace\n' + readFileSync(join(dir, 'workflows/car_handover/transitions/close.yaml'), 'utf8');
    put('workflows/car_handover/transitions/close.yaml', mine);
    srv.export = { files: exportOf() };
    const r = await wb(['pull', '--env', 'dev', '--dir', dir, '--adopt']);
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(dir, 'workflows/car_handover/workflow.yaml')), 'the missing file of the object is written');
    assert.equal(readFileSync(join(dir, 'workflows/car_handover/transitions/close.yaml'), 'utf8'), mine, 'the local file is untouched');
  });
});
