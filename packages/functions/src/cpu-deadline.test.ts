import assert from 'node:assert/strict';
import { describe, mock, test } from 'node:test';
import { runFunction } from './sandbox.ts';

const REQ = { input: null, now: '2026-01-01T00:00:00.000Z' };

describe('[functions] the cpu deadline starts when the user code starts', () => {
  test('an infinite loop is cut off after about cpuMs of the sandbox clock, not at the prelude backstop', async () => {
    // A fake clock that advances 1 ms per read makes the budget a count of interrupt checks, so nothing here waits or depends on machine load.
    let t = 0;
    const clock = mock.method(Date, 'now', () => t++);
    try {
      const r = await runFunction({ ...REQ, code: '() => { while (true) {} }', limits: { cpuMs: 100 } });
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.error.code, 'function_timeout');
        assert.match(r.error.message, /exceeded 100 ms/);
      }
      // ~105 reads when the deadline is reset right before the user's code; a deadline left at the prelude backstop (max(1000 ms, cpuMs)) needs 1000+
      assert.ok(t >= 100 && t < 500, `the loop ran for ${t} clock reads`);
    } finally {
      clock.mock.restore();
    }
  });
});
