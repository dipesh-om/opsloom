import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { Io } from './io.ts';
import { run } from './main.ts';
import { startTestServer, type TestServer } from './test-server.ts';

// Fictional key, built at run time (the shape the server issues, obviously fake).
const KEY = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;

let srv: TestServer;
let tmp: string;
before(async () => {
  srv = await startTestServer(KEY);
});
after(async () => {
  await srv.close();
});
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-cli-status-'));
  mkdirSync(join(tmp, 'environments'));
  writeFileSync(join(tmp, 'environments/dev.yaml'), `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: locked\n`);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function wb(argv: string[], more: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const io: Io = { stdout: { write: (s) => ((out += s), true) }, stderr: { write: (s) => ((err += s), true) }, stdin: Readable.from([]), env: { WB_API_KEY_DEV: KEY, WB_SERVER_DEV: srv.url, ...more }, cwd: tmp, home: join(tmp, 'home'), platform: 'linux', keychain: false };
  return { code: await run(argv, io), out, err };
}

const dto = (drift: unknown[]): unknown => ({
  mode: 'locked',
  unlockedUntil: null,
  lastDeployment: { id: 'd1', planId: null, commit: 'c0ffee3', environment: 'dev', actorKind: 'api_key', startedAt: 't', finishedAt: 't', result: 'applied', verify: null, watch: null },
  drift,
});

describe('[platform] wb status', () => {
  it('wb status exits 0 with no drift and prints one line per environment', async () => {
    srv.status = dto([]);
    const r = await wb(['status', '--dir', tmp]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /dev\s+c0ffee3\s+locked\s+0/);
  });

  it('wb status exits 3 on drift and lists the object ids only', async () => {
    srv.status = dto([{ objectId: 'connector:crm', appliedHash: 'a', currentHash: 'b' }]);
    const r = await wb(['status', '--dir', tmp]);
    assert.equal(r.code, 3, r.err);
    assert.match(r.out, /dev\s+c0ffee3\s+locked\s+1/);
    assert.match(r.out, /connector:crm/);
    const j = await wb(['status', '--dir', tmp, '--json']);
    assert.equal(j.code, 3);
    assert.equal((JSON.parse(j.out) as { drift: boolean }).drift, true);
  });

  it('a status this CLI does not understand is exit 1', async () => {
    srv.status = { mode: 'weird' };
    assert.equal((await wb(['status', '--dir', tmp])).code, 1);
  });

  it('wb status exits 1 when the server fails', async () => {
    srv.status = dto([]);
    srv.fail = { status: 503, message: 'down' };
    try {
      assert.equal((await wb(['status', '--dir', tmp])).code, 1);
    } finally {
      srv.fail = null;
    }
  });

  it('one environment drifting and another failing is exit 1, not 3', async () => {
    const other = await startTestServer(KEY);
    writeFileSync(join(tmp, 'environments/prod.yaml'), `key: prod\nserver: ${other.url}\nworkspace: demo-ws\nlock: locked\n`);
    srv.status = dto([{ objectId: 'connector:crm', appliedHash: 'a', currentHash: null }]);
    other.fail = { status: 500, message: 'boom' };
    try {
      const r = await wb(['status', '--dir', tmp], { WB_API_KEY_PROD: KEY, WB_SERVER_PROD: other.url });
      assert.equal(r.code, 1);
    } finally {
      await other.close();
    }
  });
});
