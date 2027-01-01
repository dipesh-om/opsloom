import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { DRAIN_SQL, jobFields, acquireLock, assertOwnProcess, lockHeld, processCwd, waitDrained, waitForBuild } from './snapshot-build.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'snapbuild-'));

describe('[testing] snapshot build lock', () => {
  test('a second builder is refused while the first lives; release frees it', () => {
    const root = tmp();
    const a = acquireLock('t1', { root, pid: process.pid });
    assert.ok(a);
    assert.equal(acquireLock('t1', { root, pid: process.pid }), null);
    assert.equal(lockHeld('t1', { root }), true);
    a.release();
    assert.equal(lockHeld('t1', { root }), false);
    assert.ok(acquireLock('t1', { root }));
  });

  test('a lock whose builder is gone is taken over', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 't1'));
    fs.writeFileSync(path.join(root, 't1', '.lock'), '999999999');
    assert.equal(lockHeld('t1', { root }), false);
    assert.ok(acquireLock('t1', { root }));
  });

  test('release leaves a lock another builder took over', () => {
    const root = tmp();
    const a = acquireLock('t1', { root, pid: process.pid });
    fs.writeFileSync(path.join(root, 't1', '.lock'), String(process.ppid));
    a.release();
    assert.equal(lockHeld('t1', { root }), true);
  });

  test('an empty lock file is stale, a leftover temp file is not left behind', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 't1'));
    fs.writeFileSync(path.join(root, 't1', '.lock'), '');
    assert.ok(acquireLock('t1', { root }));
    assert.deepEqual(fs.readdirSync(path.join(root, 't1')), ['.lock']);
  });

  test('tiers lock separately', () => {
    const root = tmp();
    assert.ok(acquireLock('t1', { root }));
    assert.ok(acquireLock('t2', { root }));
  });
});

describe('[testing] snapshot build drain wait', () => {
  const zero = { outboxPending: 0, timersDueSoon: 0, jobsWaiting: 0, jobsActive: 0 };

  test('returns once everything is zero', async () => {
    let n = 0;
    const c = await waitDrained({ read: async () => (n++ < 2 ? { ...zero, jobsActive: 1 } : zero), sleep: async () => {}, pollMs: 1 });
    assert.deepEqual(c, zero);
    assert.equal(n, 3);
  });

  test('times out naming the field that is still nonzero', async () => {
    let t = 0;
    await assert.rejects(
      waitDrained({ read: async () => ({ ...zero, outboxPending: 4 }), sleep: async () => { t += 1000; }, now: () => t, timeoutMs: 3000 }),
      /not drained: outboxPending=4/,
    );
  });
});

describe('[testing] snapshot build stops only its own processes', () => {
  test('a cwd inside the worktree passes, outside or a sibling prefix is refused', () => {
    assertOwnProcess(1, '/w/a', () => '/w/a/apps/server');
    assert.throws(() => assertOwnProcess(1, '/w/a', () => '/w/b'), /outside/);
    assert.throws(() => assertOwnProcess(1, '/w/a', () => '/w/ab'), /outside/);
  });

  test('reads the working directory of a live process, and says ENOENT for a pid that is gone', () => {
    assert.equal(processCwd(process.pid), fs.realpathSync(process.cwd()));
    assert.throws(() => processCwd(2 ** 30), { code: 'ENOENT' });
  });
});

describe('[testing] snapshot build drain sql', () => {
  test('a pending outbox row counts only when it is due now (scheduled hourly jobs do not block a build)', () => {
    assert.match(DRAIN_SQL, /state = 'pending' and available_at <= now\(\)/);
  });
});

describe('[testing] snapshot build job counts', () => {
  test('the scheduler repeatables in wb_system do not count; delayed jobs elsewhere, waiting and prioritized ones do', () => {
    assert.deepEqual(jobFields({ wb_system: { delayed: 13 }, wb_jobs: {} }), { jobsWaiting: 0, jobsActive: 0 });
    assert.deepEqual(jobFields({ wb_system: { delayed: 13, waiting: 1 }, wb_jobs: { delayed: 2, prioritized: 1, active: 3 } }), { jobsWaiting: 4, jobsActive: 3 });
  });
});

describe('[testing] snapshot build scrub', () => {
  test('sessions, throttle state and the build stack\'s encrypted JWKS are not saved', async () => {
    const { SCRUB_SQL } = await import('./snapshot-build.mjs');
    assert.deepEqual(SCRUB_SQL, ['truncate identity.sessions', 'truncate public.rate_buckets', 'truncate identity.jwks']);
  });
});

describe('[testing] snapshot build waits for another job\'s build of the same key', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => { t += ms; } };
  };

  test('takes the lock at once when it is free', async () => {
    const lock = { release() {} };
    const r = await waitForBuild({ tryLock: () => lock, built: () => false, ...clock(), timeoutMs: 60_000 });
    assert.deepEqual(r, { lock });
  });

  test('another builder holds the lock: waits, then reports the key built (no second build)', async () => {
    let polls = 0;
    const r = await waitForBuild({ tryLock: () => null, built: () => ++polls > 3, ...clock(), timeoutMs: 600_000, pollMs: 5000 });
    assert.deepEqual(r, { built: true });
    assert.equal(polls, 4);
  });

  test('the other builder failed and released: takes the lock over and builds', async () => {
    const lock = { release() {} };
    let tries = 0;
    const r = await waitForBuild({ tryLock: () => (++tries > 2 ? lock : null), built: () => false, ...clock(), timeoutMs: 600_000, pollMs: 5000 });
    assert.deepEqual(r, { lock });
  });

  test('gives up after the timeout, saying so (no hang)', async () => {
    await assert.rejects(waitForBuild({ tryLock: () => null, built: () => false, ...clock(), timeoutMs: 30_000, pollMs: 5000 }), /still held after 30 s/);
  });

  test('timeout 0 (the default for a local build) refuses at once like before', async () => {
    await assert.rejects(waitForBuild({ tryLock: () => null, built: () => false, ...clock(), timeoutMs: 0 }), /another .* build holds the lock/);
  });
});

describe('[testing] snapshot build waits: a builder that died', () => {
  test('a builder killed or cancelled (its pid is gone, lock file left behind) is taken over at the next poll, not waited out', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lockdead-'));
    try {
      fs.mkdirSync(path.join(root, 't1'), { recursive: true });
      fs.writeFileSync(path.join(root, 't1', '.lock'), '2147483646'); // no such process
      let slept = 0;
      const got = await waitForBuild({ tryLock: () => acquireLock('t1', { root }), built: () => false, timeoutMs: 600_000, sleep: async () => { slept++; }, tier: 't1' });
      assert.ok(got.lock, 'took the lock over');
      assert.equal(slept, 0);
      got.lock.release();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
