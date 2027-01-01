import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createWorkerHost } from './index.ts';
import type { SandboxRequest, WorkerLike } from './index.ts';

// #967: a call waits in the host's FIFO for a free worker. With no wait limit a stalled worker (a cold start) holds every
// later call for as long as it takes; the limit makes the call fail clearly, as an infrastructure failure, not hang.
const REQ: SandboxRequest = { code: '() => 1', input: null, now: '2026-01-01T00:00:00.000Z' };

/** A worker that takes every request and never answers. */
const silentSpawn = (): WorkerLike => ({ postMessage: () => {}, onMessage: () => {}, terminate: () => {} });

describe('[functions] a queued call has a wait limit', () => {
  test('a call that waits longer than queueTimeoutMs fails as function_error, infra, naming the wait', async () => {
    const host = createWorkerHost(silentSpawn, { size: 1, hardTimeoutMs: 60_000, queueTimeoutMs: 50 });
    try {
      void host.run(REQ); // takes the only worker and never finishes
      const t0 = performance.now();
      const r = await host.run(REQ);
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.error.code, 'function_error');
        assert.equal(r.error.infra, true);
        assert.match(r.error.message, /waited more than 50 ms for a function worker/);
      }
      assert.ok(performance.now() - t0 < 2_000);
    } finally {
      await host.close();
    }
  });
});
