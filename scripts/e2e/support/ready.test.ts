import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { assertStackReady, stackUrls } from './ready.ts';

const ENV = { SERVER_URL: 'http://127.0.0.1:56703', BUILDER_URL: 'http://127.0.0.1:56701', OPS_URL: 'http://127.0.0.1:56702', MOCKS_URL: 'http://127.0.0.1:56704' };

/** `answers` maps a url to a status number or an error string (thrown); anything else answers 200. */
function fakeFetch(answers: Record<string, number | string>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const a = answers[String(input)];
    if (typeof a === 'string') throw new Error(a);
    return new Response('{}', { status: a ?? 200 });
  }) as typeof fetch;
}

/** A fake clock: `sleep` advances `now`, so the budget runs out after a fixed number of tries whatever the machine's load. */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

/** A budget of 50 pauses of 1 ms on a fake clock, so a service that never answers fails the test at once and always after the same number of tries. */
const FAST = () => ({ budgetMs: 50, pauseMs: 1, ...fakeClock() });

/** Answers `script[i]` on call i for one url (a number is a status, a string is thrown), 200 once the script is spent; every other url answers 200. */
function scripted(url: string, script: Array<number | string>): { f: typeof fetch; calls: () => number } {
  let n = 0;
  const f = (async (input: string | URL | Request) => {
    if (String(input) !== url) return new Response('{}');
    const a = script[n++];
    if (typeof a === 'string') throw new Error(a);
    return new Response('{}', { status: a ?? 200 });
  }) as typeof fetch;
  return { f, calls: () => n };
}

describe('[testing] e2e stack readiness', () => {
  test('passes when every service answers 2xx', async () => {
    await assertStackReady({ fetch: fakeFetch({}), env: ENV });
  });

  test('names every service that is down', async () => {
    await assert.rejects(
      assertStackReady({
        env: ENV,
        ...FAST(),
        fetch: fakeFetch({ 'http://127.0.0.1:56704/health': 'ECONNREFUSED', 'http://127.0.0.1:56703/health/ready': 503 }),
      }),
      /Stack not ready: server \(http:\/\/127\.0\.0\.1:56703\/health\/ready: HTTP 503\), mocks \(http:\/\/127\.0\.0\.1:56704\/health: ECONNREFUSED\)\n--- server: response body \(first 15 lines\) ---\n\{\}$/,
    );
  });

  test('a dev server that is silent for its first tries (a cold compile) is waited for', async () => {
    const b = scripted('http://127.0.0.1:56701', ['timeout', 'timeout']);
    await assertStackReady({ fetch: b.f, env: ENV, budgetMs: 5000, pauseMs: 1 });
    assert.equal(b.calls(), 3);
  });

  test('an answer that is not 2xx is retried, not final', async () => {
    const o = scripted('http://127.0.0.1:56702', [500, 404]);
    await assertStackReady({ fetch: o.f, env: ENV, budgetMs: 5000, pauseMs: 1 });
    assert.equal(o.calls(), 3);
  });

  test('a service that never answers fails after the budget, naming it and the last error', async () => {
    const o = scripted('http://127.0.0.1:56702', Array(100000).fill('socket hang up'));
    await assert.rejects(assertStackReady({ fetch: o.f, env: ENV, ...FAST(), logs: {} }), /^Error: Stack not ready: ops \(http:\/\/127\.0\.0\.1:56702: socket hang up\)$/);
    assert.equal(o.calls(), 50, 'it retried until the (fake) budget ran out');
  });

  test('a failing response prints the first 15 lines of its body, and the last 20 of the service log when its path is known', async () => {
    const body = Array.from({ length: 30 }, (_, i) => `body line ${i + 1}`).join('\n');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-'));
    const log = path.join(dir, 'ops.log');
    fs.writeFileSync(log, Array.from({ length: 50 }, (_, i) => `log line ${i + 1}`).join('\n'));
    const f = (async (input: string | URL | Request) => (String(input) === 'http://127.0.0.1:56702' ? new Response(body, { status: 500 }) : new Response('{}'))) as typeof fetch;
    const err = await assertStackReady({ fetch: f, env: ENV, ...FAST(), logs: { ops: log } }).then(() => null, (e: Error) => e.message);
    assert.ok(err, 'throws');
    assert.match(err, /Stack not ready: ops \(http:\/\/127\.0\.0\.1:56702: HTTP 500\)/);
    assert.match(err, /body line 1\b/);
    assert.match(err, /body line 15\b/);
    assert.doesNotMatch(err, /body line 16\b/);
    assert.match(err, /log line 50\b/);
    assert.match(err, /log line 31\b/);
    assert.doesNotMatch(err, /log line 30\b/);
    fs.rmSync(dir, { recursive: true });
  });

  test('a service that failed without a response, or whose log is missing, adds nothing and does not throw its own error', async () => {
    const o = scripted('http://127.0.0.1:56702', Array(100000).fill('socket hang up'));
    const err = await assertStackReady({ fetch: o.f, env: ENV, ...FAST(), logs: { ops: '/nonexistent/ops.log' } }).then(() => null, (e: Error) => e.message);
    assert.equal(err, 'Stack not ready: ops (http://127.0.0.1:56702: socket hang up)');
  });

  test('E2E_READY_BUDGET_MS sets the budget', async () => {
    const o = scripted('http://127.0.0.1:56702', Array(100000).fill(500));
    await assert.rejects(assertStackReady({ fetch: o.f, env: { ...ENV, E2E_READY_BUDGET_MS: '60' }, pauseMs: 1, ...fakeClock() }), /ops/);
    assert.equal(o.calls(), 60);
  });

  test('skips mailpit when MAILPIT_URL is unset and checks it when set', async () => {
    const seen: string[] = [];
    const f = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response('{}');
    }) as typeof fetch;
    await assertStackReady({ fetch: f, env: ENV, ...FAST() });
    assert.ok(!seen.some((u) => u.includes('/api/v1/info')));
    seen.length = 0;
    await assertStackReady({ fetch: f, env: { ...ENV, MAILPIT_URL: 'http://127.0.0.1:8025' } });
    assert.ok(seen.includes('http://127.0.0.1:8025/api/v1/info'));
  });

  test('there is no default server: an unset URL is an error naming it, never a fallback', () => {
    for (const k of Object.keys(ENV)) {
      const { [k]: _gone, ...rest } = ENV as Record<string, string>;
      assert.throws(() => stackUrls(rest), new RegExp(`${k} is not set`));
    }
  });

  test('urls follow the env of a track stack', () => {
    const u = stackUrls(ENV);
    assert.equal(u.server, 'http://127.0.0.1:56703/health/ready');
    assert.equal(u.builder, 'http://127.0.0.1:56701');
  });
});
