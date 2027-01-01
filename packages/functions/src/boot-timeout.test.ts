import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createNodeFunctionHost } from './hosts/node.ts';

// A worker announces `ready` once its WASM is loaded; under CI load (50-90 on 32 cores) that took longer than the 15 s boot guard and
// the parity case that was only waiting for the worker failed as function_error. The guard is an option now; the call's own hard
// timeout still starts only when the worker is ready.
const REQ = { code: '() => 1', input: null, now: '2026-01-01T00:00:00.000Z' };

describe('[functions] worker boot guard is an option of the node host', () => {
  test('a boot guard that is too short names itself: function_error, infra, "did not start within 1 ms"', async () => {
    const host = createNodeFunctionHost({ size: 1, bootTimeoutMs: 1 });
    try {
      const r = await host.run(REQ);
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.error.code, 'function_error');
        assert.match(r.error.message, /did not start within 1 ms/);
      }
    } finally {
      await host.close();
    }
  });

  test('a generous boot guard runs the call; its hard timeout still applies after ready', async () => {
    const host = createNodeFunctionHost({ size: 1, bootTimeoutMs: 120_000, hardTimeoutMs: 5_000 });
    try {
      const r = await host.run(REQ);
      assert.equal(r.ok, true);
      const loop = await host.run({ code: '() => { while (true) {} }', input: null, now: REQ.now, limits: { cpuMs: 200 } });
      assert.equal(loop.ok, false);
      if (!loop.ok) assert.equal(loop.error.code, 'function_timeout');
    } finally {
      await host.close();
    }
  });
});
