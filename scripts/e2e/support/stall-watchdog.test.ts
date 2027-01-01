import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { DEFAULT_STALL_MS, DEFAULT_TEARDOWN_MS, StallWatchdog, stallMsFromEnv, teardownMsFromEnv, type Timers } from './stall-watchdog.ts';

/** Fake timers: `advance` moves time and runs what is due, so nothing here waits on the wall clock. */
function fakeTimers(): Timers & { advance: (ms: number) => void } {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    set: (fn, ms) => {
      pending.set(next, { at: now + ms, fn });
      return next++;
    },
    clear: (h) => void pending.delete(h as number),
    advance: (ms) => {
      now += ms;
      for (const [id, p] of [...pending]) if (p.at <= now) { pending.delete(id); p.fn(); }
    },
  };
}

describe('[testing] e2e stall watchdog', () => {
  test('names the test that was running when the run went quiet', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.runStarted();
    dog.testStarted('rules/invoice_due-term-list.e2e.ts:27 tip 50 gives 4,550');
    t.advance(999);
    assert.deepEqual(seen, []);
    t.advance(1);
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /no test started or finished for 1 s while running: rules\/invoice_due-term-list\.e2e\.ts:27 tip 50 gives 4,550/);
  });

  test('a slow but moving run never fires: every event restarts the clock', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.runStarted();
    for (let i = 0; i < 100; i++) {
      t.advance(900);
      dog.testStarted(`t${i}`);
      t.advance(900);
      dog.testEnded(`t${i}`);
    }
    assert.deepEqual(seen, []);
  });

  test('a hang between tests says no test was running, and after which one', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.testStarted('a');
    dog.testEnded('a');
    t.advance(1000);
    assert.match(seen[0]!, /after the end of a, no test running/);
  });

  test('a hang before the first test is caught', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    new StallWatchdog(1000, (m) => seen.push(m), t).runStarted();
    t.advance(1000);
    assert.match(seen[0]!, /before the first test/);
  });

  test('a test with a long own timeout is not killed at the base limit, only past timeout + 60 s', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.testStarted('long', 900_000);
    t.advance(900_000);
    assert.deepEqual(seen, []);
    t.advance(60_000);
    assert.match(seen[0]!, /for 960 s while running: long/);
  });

  test('a long test that declared nothing up front (in-body test.setTimeout) stays alive while it reports steps or output, and dies when they stop', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.testStarted('inbody', 60_000); // what onTestBegin sees: the default timeout, whatever the body sets later
    for (let i = 0; i < 100; i++) {
      t.advance(50_000);
      dog.progress();
    }
    assert.deepEqual(seen, []);
    t.advance(120_000);
    assert.match(seen[0]!, /while running: inbody/);
  });

  test('progress between tests keeps the base limit', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.testStarted('a', 900_000);
    dog.testEnded('a');
    t.advance(900);
    dog.progress();
    t.advance(1000);
    assert.equal(seen.length, 1);
  });

  test('after a long test ends the base limit applies again', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.testStarted('long', 900_000);
    dog.testEnded('long');
    t.advance(1000);
    assert.equal(seen.length, 1);
  });

  test('after the last test the global teardown gets its own longer limit, and a stall there names it', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.testStarted('last');
    dog.testEnded('last');
    dog.allTestsEnded(5000);
    t.advance(4000);
    dog.progress(); // output from the teardown keeps the teardown limit, not the base one
    t.advance(4999);
    assert.deepEqual(seen, []);
    t.advance(1);
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /for 5 s after the last test \(in the global teardown\), no test running/);
  });

  test('E2E_TEARDOWN_STALL_MS: default 20 min, a positive number overrides, junk falls back', () => {
    assert.equal(DEFAULT_TEARDOWN_MS, 1_200_000);
    assert.equal(teardownMsFromEnv({}), 1_200_000);
    assert.equal(teardownMsFromEnv({ E2E_TEARDOWN_STALL_MS: '900' }), 900);
    for (const bad of ['0', '-5', 'abc', '']) assert.equal(teardownMsFromEnv({ E2E_TEARDOWN_STALL_MS: bad }), 1_200_000);
  });

  test('stop() disarms it', () => {
    const t = fakeTimers();
    const seen: string[] = [];
    const dog = new StallWatchdog(1000, (m) => seen.push(m), t);
    dog.testStarted('a');
    dog.stop();
    t.advance(5000);
    assert.deepEqual(seen, []);
  });

  test('E2E_STALL_MS: default 5 min, a positive number overrides, junk falls back', () => {
    assert.equal(DEFAULT_STALL_MS, 300_000);
    assert.equal(stallMsFromEnv({}), 300_000);
    assert.equal(stallMsFromEnv({ E2E_STALL_MS: '250' }), 250);
    for (const bad of ['0', '-5', 'abc', '']) assert.equal(stallMsFromEnv({ E2E_STALL_MS: bad }), 300_000);
  });

  test('the e2e config registers the stall reporter', () => {
    const cfg = fs.readFileSync(new URL('../playwright.config.ts', import.meta.url), 'utf8');
    assert.match(cfg, /support\/stall-reporter\.ts/);
    const rep = fs.readFileSync(new URL('./stall-reporter.ts', import.meta.url), 'utf8');
    for (const hook of ['onStepBegin', 'onStepEnd', 'onStdOut', 'onStdErr', 'allTestsEnded']) assert.match(rep, new RegExp(`${hook}\\(`));
  });
});
