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
  tmp = mkdtempSync(join(tmpdir(), 'wb-cli-watch-'));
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

async function wb(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const io: Io = {
    stdout: { write: (s) => ((out += s), true) },
    stderr: { write: (s) => ((err += s), true) },
    stdin: Readable.from([]),
    env: { WB_API_KEY_DEV: KEY, WB_SERVER_DEV: srv.url, WB_WATCH_POLL_MS: '5' },
    cwd: tmp,
    home: join(tmp, 'home'),
    platform: 'linux',
    keychain: false,
  };
  return { code: await run(argv, io), out, err };
}

const dep = (finishedAt: string | null): unknown => ({ id: DEP, planId: null, commit: null, environment: 'dev', actorKind: 'api_key', startedAt: 't', finishedAt, result: 'applied', verify: null, watch: null });
const row = (objectId: string, before: number, after: number, changedByDeploy: boolean, via?: string): unknown => ({ objectId, before, after, changedByDeploy, ...(via ? { via } : {}) });
const watchDto = (forMinutes: number, rows: unknown[]): unknown => ({ deploymentId: DEP, forMinutes, rows });
const watchBodies = (): { forMinutes: number }[] => srv.requests.filter((r) => r.url?.endsWith('/watch')).map((r) => JSON.parse(r.body!) as { forMinutes: number });

describe('[platform] wb watch', () => {
  it('polls until the window ends, prints each row once, and exits 2 (not the 1 of an error) when a failure tied to the deploy grew', async () => {
    // the window ended long ago: a single final look
    srv.deploymentGet = dep(new Date(Date.now() - 3 * 3600_000).toISOString());
    srv.watches = [watchDto(30, [row('transition:hand_over.finish', 0, 9, true), row('workflow:other', 1, 1, false)])];
    const r = await wb(['watch', '--env', 'dev', '--dir', dir, '--deployment', DEP, '--for', '30m']);
    assert.equal(r.code, 2, r.err);
    assert.match(r.out, /transition:hand_over\.finish\s+0\s+9\s+yes/);
    assert.match(r.out, /workflow:other\s+1\s+1\s+no/);
    assert.deepEqual(watchBodies(), [{ forMinutes: 30 }]);
  });

  it('a window still open polls again and prints only new or changed rows', async () => {
    srv.deploymentGet = dep(new Date(Date.now() - 10_000).toISOString());
    // the end of the 1 minute window passes during the polling (5 ms between looks), so there are several looks
    srv.watches = [watchDto(1, []), watchDto(1, [row('operation:erp.sync', 0, 2, false)]), watchDto(1, [row('operation:erp.sync', 0, 2, false)])];
    // the window closes after the third look, not after a clock delay: a slow runner must not skip the looks that carry the row
    const closer = setInterval(() => { if (watchBodies().length >= 3) { srv.deploymentGet = dep(new Date(Date.now() - 3 * 3600_000).toISOString()); clearInterval(closer); } }, 2);
    const r = await wb(['watch', '--env', 'dev', '--dir', dir, '--deployment', DEP, '--for', '1m']).finally(() => clearInterval(closer));
    assert.equal(r.code, 0, r.err);
    assert.equal((r.out.match(/operation:erp\.sync/g) ?? []).length, 1, 'printed once');
    assert.ok(watchBodies().length >= 2);
  });

  it('shows the object a failure is reached through', async () => {
    srv.deploymentGet = dep(new Date(Date.now() - 3 * 3600_000).toISOString());
    srv.watches = [watchDto(30, [row('workflow:hand_over', 0, 4, true, 'function:odo_check')])];
    const r = await wb(['watch', '--env', 'dev', '--dir', dir, '--deployment', DEP, '--json']);
    const j = JSON.parse(r.out) as { rows: { via?: string }[] };
    assert.equal(j.rows[0]!.via, 'function:odo_check');
  });

  it('refuses a bad --for, a missing --deployment and an unfinished deployment, with no watch call', async () => {
    srv.deploymentGet = dep(null);
    for (const argv of [['--deployment', DEP, '--for', '0m'], ['--deployment', DEP, '--for', '2000m'], ['--deployment', DEP, '--for', 'soon'], ['--for', '30m'], ['--deployment', 'x/../y']]) {
      assert.equal((await wb(['watch', '--env', 'dev', '--dir', dir, ...argv])).code, 1, argv.join(' '));
    }
    assert.equal((await wb(['watch', '--env', 'dev', '--dir', dir, '--deployment', DEP])).code, 1);
    assert.equal(watchBodies().length, 0);
  });

  it('only the last look decides: a row that grew on an early poll and is gone from the window at the end is exit 0', async () => {
    srv.deploymentGet = dep(new Date(Date.now() - 10_000).toISOString());
    srv.watches = [watchDto(1, [row('workflow:hand_over', 0, 5, true)]), watchDto(1, [])];
    // the window closes after the third look, not after a clock delay: a slow runner must not skip the looks that carry the row
    const closer = setInterval(() => { if (watchBodies().length >= 3) { srv.deploymentGet = dep(new Date(Date.now() - 3 * 3600_000).toISOString()); clearInterval(closer); } }, 2);
    const r = await wb(['watch', '--env', 'dev', '--dir', dir, '--deployment', DEP, '--for', '1m']).finally(() => clearInterval(closer));
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /workflow:hand_over/, 'it was printed when it appeared');
  });

  it('a server error is exit 1, not the 2 of a regression', async () => {
    srv.fail = { status: 500, message: 'boom' };
    try {
      assert.equal((await wb(['watch', '--env', 'dev', '--dir', dir, '--deployment', DEP])).code, 1);
    } finally {
      srv.fail = null;
    }
  });

  it('warns when the deployment belongs to another environment than --env', async () => {
    srv.deploymentGet = { ...(dep(new Date(Date.now() - 3 * 3600_000).toISOString()) as object), environment: 'qa' };
    srv.watches = [watchDto(30, [])];
    const r = await wb(['watch', '--env', 'dev', '--dir', dir, '--deployment', DEP]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /environment qa/);
  });
});
