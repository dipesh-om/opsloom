import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const DEP = '00000000-0000-4000-8000-0000000000d1';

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
  tmp = mkdtempSync(join(tmpdir(), 'wb-cli-verify-'));
  dir = join(tmp, 'pkg');
  srv.requests.length = 0;
  srv.verifies = [];
  srv.verifyAccepted = { deploymentId: DEP };
  for (const [p, t] of loadFixture()) put(p, t);
  put('environments/dev.yaml', `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: open\n`);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function put(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

async function wb(argv: string[]): Promise<{ code: number; out: string; err: string }> {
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
  return { code: await run(argv, io), out, err };
}

const result = (rows: unknown[], over: Record<string, unknown> = {}): unknown => ({ deploymentId: DEP, rows, finishedAt: '2030-01-01T00:00:00.000Z', ...over });
const working = { objectId: 'report:handovers_by_hub', check: 'report_build', status: 'working', detail: 'report status ready' };
const failing = { objectId: 'report:handovers_by_hub', check: 'report_build', status: 'failing', detail: 'report status broken' };
const skipped = { objectId: 'connector:crm', check: 'connector_test:create_lead', status: 'skipped', detail: 'write operation, never called by verify' };

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb verify', () => {
  it('exits 1 on a skip that is not neutral (a deadline cut, a missing right, a rate limit) and prints it', async () => {
    for (const detail of ['deadline passed before this check started', 'the caller may not run this check (forbidden)', 'rate limited']) {
      srv.verifies = [result([working, skipped, { objectId: 'connector:crm', check: 'connector_test:search_lead', status: 'skipped', detail, blocking: true }])];
      const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
      assert.equal(r.code, 1, `${detail}: ${r.out}`);
      assert.match(r.out, /1 not checked/);
      assert.match(r.out, new RegExp(detail.slice(0, 12)));
      assert.equal((JSON.parse((await wb(['verify', '--env', 'dev', '--dir', dir, '--json'])).out) as { blocking: number }).blocking, 1);
    }
  });

  it('a neutral skip (no blocking flag, or blocking false) still exits 0', async () => {
    srv.verifies = [result([working, skipped, { ...skipped, blocking: false }])];
    expectOk(await wb(['verify', '--env', 'dev', '--dir', dir]));
  });

  it('exits 0 when nothing is failing, and sends the local access expectations', async () => {
    srv.verifies = [result([working, skipped])];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /OBJECT\s+CHECK\s+STATUS\s+DETAIL/);
    assert.match(r.out, /0 failing/);
    const sent = JSON.parse(srv.requests.find((q) => q.method === 'POST')!.body!) as { deploymentId?: string; accessTests: { key: string; role: string }[] };
    assert.equal(sent.deploymentId, undefined);
    assert.deepEqual(sent.accessTests.map((a) => [a.key, a.role]), [['driver_cannot_read_phone', 'driver']]);
  });

  it('exits 1 when any row is failing, tied to its object', async () => {
    srv.verifies = [result([working, failing])];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.out, /report:handovers_by_hub\s+report_build\s+failing/);
    assert.match(r.out, /1 failing/);
  });

  it('polls until finishedAt is set', async () => {
    srv.verifies = [{ deploymentId: DEP, rows: [] }, { deploymentId: DEP, rows: [] }, result([working])];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 0, r.err);
    assert.equal(srv.requests.filter((q) => q.method === 'GET').length, 3);
  });

  it('--json prints one document with the rows, and --deployment is sent', async () => {
    srv.verifies = [result([failing, skipped])];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir, '--json', '--deployment', DEP]);
    assert.equal(r.code, 1);
    const doc = JSON.parse(r.out) as { ok: boolean; failing: number; rows: { status: string }[]; deploymentId: string };
    assert.deepEqual({ ok: doc.ok, failing: doc.failing, statuses: doc.rows.map((x) => x.status), id: doc.deploymentId }, { ok: true, failing: 1, statuses: ['failing', 'skipped'], id: DEP });
    assert.equal((JSON.parse(srv.requests.find((q) => q.method === 'POST')!.body!) as { deploymentId: string }).deploymentId, DEP);
  });

  it('refuses a deployment id that is not a uuid before any request', async () => {
    const r = await wb(['verify', '--env', 'dev', '--dir', dir, '--deployment', 'nope']);
    assert.equal(r.code, 1);
    assert.equal(srv.requests.length, 0);
  });

  it('never prints the API key or control characters from the server, in text or in --json', async () => {
    const hostile = { ...failing, detail: `bad ${KEY}\u001b[31m red` };
    srv.verifies = [result([hostile])];
    for (const extra of [[], ['--json']]) {
      const r = await wb(['verify', '--env', 'dev', '--dir', dir, ...extra]);
      assert.equal(r.code, 1);
      assert.ok(!r.out.includes(KEY) && !r.err.includes(KEY));
      assert.ok(!r.out.includes('\u001b'));
    }
  });

  it('an answer in a shape it does not know is a protocol failure, exit 1', async () => {
    srv.verifies = [{ nope: true }];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.err, /shape this CLI does not understand/);
  });

  it('an invalid tests/access file fails the verify with exit 1, naming the path only, before any request', async () => {
    put('tests/access/broken_one.yaml', 'key: broken_one\nrole: [secret-value-zz\n');
    const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.err, /tests\/access\/broken_one\.yaml/);
    assert.ok(!r.err.includes('secret-value-zz'));
    assert.equal(srv.requests.length, 0);
  });

  it('waits for the result of its own run: a result of another run is not printed', async () => {
    srv.verifyAccepted = { deploymentId: DEP, runId: 'run-2' };
    srv.verifies = [result([failing], { runId: 'run-1' }), result([working], { runId: 'run-2' })];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /0 failing/);
    assert.equal(srv.requests.filter((q) => q.method === 'GET').length, 2);
  });

  it('a result of a newer run means this one was superseded: exit 1', async () => {
    srv.verifyAccepted = { deploymentId: DEP, runId: 'run-2' };
    srv.verifies = [result([working], { runId: 'run-3' })];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir]);
    assert.equal(r.code, 1);
    assert.match(r.err, /superseded/);
  });

  it('removes bidi and control characters from printed text', async () => {
    srv.verifies = [result([{ ...failing, detail: 'a\u202Eb\u2066c\u2069d\u200be' }])];
    const r = await wb(['verify', '--env', 'dev', '--dir', dir, '--json']);
    assert.ok(!/[\u202a-\u202e\u2066-\u2069\u200b-\u200f]/.test(r.out));
  });
});
