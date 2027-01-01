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
  tmp = mkdtempSync(join(tmpdir(), 'wb-cli-test-'));
  dir = join(tmp, 'pkg');
  srv.requests.length = 0;
  srv.sampleRuns = {};
  srv.sampleSkips = {};
  srv.sampleErrors = {};
  // the fixture package (fictional car handover data) plus an environment pointing at the fake server
  for (const [p, t] of loadFixture()) if (!p.startsWith('tests/access/')) put(p, t);
  put('environments/dev.yaml', `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: open\n`);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function put(path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

interface Run { code: number; out: string; err: string }
async function wb(argv: string[], env: Record<string, string | undefined> = {}): Promise<Run> {
  let out = '';
  let err = '';
  const io: Io = {
    stdout: { write: (s) => ((out += s), true) },
    stderr: { write: (s) => ((err += s), true) },
    stdin: Readable.from([]),
    env,
    cwd: tmp,
    home: join(tmp, 'home'),
    platform: 'linux',
    keychain: false,
  };
  const code = await run(argv, io);
  return { code, out, err };
}
const withKey = { WB_API_KEY_DEV: KEY, get WB_SERVER_DEV(): string { return srv.url; } };

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb test', () => {
  it('wb test runs function tests in QuickJS and reports a failing expected value with firstDiff path', async () => {
    const ok = await wb(['test', '--dir', dir]);
    assert.equal(ok.code, 0, ok.err + ok.out);
    assert.match(ok.out, /accepts a higher reading/);
    assert.match(ok.out, /rejects a lower reading/);
    assert.equal(srv.requests.length, 0, 'local tests make no network call');

    put('functions/odo_check/tests.yaml', 'tests:\n  - name: wrongly expects a pass\n    input:\n      odometer_in: 100\n      odometer_out: 90\n    expect:\n      ok: true\n');
    const bad = await wb(['test', '--dir', dir, '--json']);
    assert.equal(bad.code, 1);
    const j = JSON.parse(bad.out);
    assert.equal(j.ok, false);
    assert.equal(j.error.reason, 'tests_failed');
    const f = j.functions.find((x: { key: string }) => x.key === 'odo_check');
    assert.deepEqual(f.results.map((r: { name: string; ok: boolean; diff?: string }) => [r.name, r.ok, r.diff]), [['wrongly expects a pass', false, 'ok']]);
    // paths and names only: no actual or expected value is printed
    assert.equal(JSON.stringify(j).includes('"output"'), false);
    const human = await wb(['test', '--dir', dir]);
    assert.equal(human.code, 1);
    assert.match(human.out, /FAIL .*wrongly expects a pass.*at ok/);
  });

  it('wb test runs rule tests', async () => {
    const ok = await wb(['test', '--dir', dir, '--json']);
    assert.equal(ok.code, 0, ok.err + ok.out);
    const r = JSON.parse(ok.out).rules.find((x: { key: string }) => x.key === 'late_fee');
    assert.deepEqual(r.results.map((t: { name: string; ok: boolean }) => [t.name, t.ok]), [['two days late', true]]);

    put('rules/late_fee/tests.yaml', 'tests:\n  - name: two days late\n    input:\n      daily_fee: 500\n      days_late: 2\n    expect: 999\n  - name: asks for an error\n    input:\n      daily_fee: 500\n      days_late: 2\n    expect:\n      $error: invalid_argument\n');
    const bad = await wb(['test', '--dir', dir, '--json']);
    assert.equal(bad.code, 1);
    const j = JSON.parse(bad.out);
    const rr = j.rules.find((x: { key: string }) => x.key === 'late_fee');
    assert.deepEqual(rr.results.map((t: { ok: boolean }) => t.ok), [false, false]);
    assert.equal(JSON.stringify(j).includes('999'), false, 'an expected value is not printed');
    assert.equal(JSON.stringify(j).includes('1000'), false, 'an actual value is not printed');
  });

  it('a function test that loops is stopped by the same limit as the server', async () => {
    put('functions/odo_check/index.js', '(input) => { while (true) {} }\n');
    put('functions/odo_check/tests.yaml', 'tests:\n  - name: never ends\n    input:\n      odometer_in: 1\n      odometer_out: 2\n    expect:\n      ok: true\n  - name: expects the timeout\n    input:\n      odometer_in: 1\n      odometer_out: 2\n    expect:\n      $error: function_timeout\n');
    const started = Date.now();
    const r = await wb(['test', '--dir', dir, '--json']);
    assert.ok(Date.now() - started < 20_000, 'the sandbox limit stops it');
    assert.equal(r.code, 1);
    const f = JSON.parse(r.out).functions.find((x: { key: string }) => x.key === 'odo_check');
    assert.deepEqual(f.results.map((t: { ok: boolean; errorCode?: string }) => [t.ok, t.errorCode]), [[false, 'function_timeout'], [true, 'function_timeout']]);
  });

  it('--env runs the workflow samples on the server and never prints the key', async () => {
    srv.sampleRuns.car_handover = [
      { sampleId: 's1', name: 'Receive with a good odometer', transitionKey: 'receive', outcome: 'pass', committed: true, stages: [] },
      { sampleId: 's2', name: 'bad\u001b[31m one\nline', transitionKey: 'receive', outcome: 'fail', committed: false, stages: [{ stage: 'checks', expected: 'passed', actual: 'failed', keys: ['odo_ok'], ok: false }] },
    ];
    const r = await wb(['test', '--env', 'dev', '--dir', dir], withKey);
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /Receive with a good odometer/);
    assert.match(r.out, /odo_ok/);
    assert.equal(/\u001b|bad.\[31m one\nline/.test(r.out), false, 'server text is cleaned of control characters');
    assert.equal((r.out + r.err).includes(KEY), false);
    const post = srv.requests.find((q) => q.method === 'POST')!;
    assert.equal(post.url, '/v1/workspaces/demo-ws/config/samples/run');
    assert.equal(post.authorization, `Bearer ${KEY}`);
    assert.equal(post.body, '{"workflows":["car_handover"]}');
    assert.equal(srv.requests.filter((q) => q.method === 'GET').length, 0, 'workflows go by key: no list call');

    srv.sampleRuns.car_handover = [{ sampleId: 's1', name: 'ok', transitionKey: 'receive', outcome: 'pass', committed: true, stages: [] }];
    const good = await wb(['test', '--env', 'dev', '--dir', dir, '--json'], withKey);
    assert.equal(good.code, 0, good.err + good.out);
    assert.equal(JSON.parse(good.out).samples[0].results[0].outcome, 'pass');
    assert.equal(good.out.includes(KEY), false);
  });

  it('--env without a key or with a server failure exits 1 with a reason', async () => {
    const noKey = await wb(['test', '--env', 'dev', '--dir', dir, '--json']);
    assert.equal(noKey.code, 1);
    assert.equal(JSON.parse(noKey.out).error.reason, 'credentials');
      const missing = await wb(['test', '--env', 'dev', '--dir', dir, '--json'], withKey);
    assert.equal(missing.code, 1, 'the package has samples for a workflow the server does not have');
    assert.equal(JSON.parse(missing.out).error.reason, 'tests_failed');
  });

  it('an unknown flag exits 1 before any file or network access', async () => {
    const r = await wb(['test', '--env', 'dev', '--dir', dir, '--bogus'], withKey);
    assert.equal(r.code, 1);
    assert.match(r.err, /unknown option --bogus/);
    assert.equal(srv.requests.length, 0);
    const k = await wb(['test', '--dir', dir, '--adopt'], withKey);
    assert.equal(k.code, 1);
    assert.equal(srv.requests.length, 0);
  });

  it('a test file that is invalid reports a path-only error', async () => {
    put('functions/odo_check/tests.yaml', 'tests:\n  - name: no input\n    secretish: wb_test_leaked_value_123\n    expect: 1\n');
    const r = await wb(['test', '--dir', dir, '--json']);
    assert.equal(r.code, 1);
    const j = JSON.parse(r.out);
    assert.equal(j.error.reason, 'config');
    assert.ok(j.findings.some((f: { path: string }) => f.path.startsWith('functions/odo_check/tests.yaml')));
    assert.equal(r.out.includes('leaked_value'), false, 'no value from the file is printed');
  });

  it('a restricted sample is a warning: exit 0, and exit 2 with --strict; stale and skipped samples fail', async () => {
    srv.sampleRuns.car_handover = [
      { sampleId: 's1', name: 'from a real run', transitionKey: 'receive', outcome: 'restricted', committed: null, stages: [] },
      { sampleId: 's2', name: 'ok one', transitionKey: 'receive', outcome: 'pass', committed: true, stages: [] },
    ];
    const warn = await wb(['test', '--env', 'dev', '--dir', dir, '--json'], withKey);
    assert.equal(warn.code, 0, warn.err + warn.out);
    assert.equal(JSON.parse(warn.out).warnings, 1);
    const human = await wb(['test', '--env', 'dev', '--dir', dir], withKey);
    expectOk(human);
    assert.match(human.out, /warn .*from a real run.*restricted/);
    const strict = await wb(['test', '--env', 'dev', '--dir', dir, '--strict', '--json'], withKey);
    assert.equal(strict.code, 2);
    assert.equal(JSON.parse(strict.out).error.exit, 2);
    for (const outcome of ['stale', 'skipped']) {
      srv.sampleRuns.car_handover = [{ sampleId: 's1', name: 'x', transitionKey: 'receive', outcome, committed: null, stages: [] }];
      assert.equal((await wb(['test', '--env', 'dev', '--dir', dir], withKey)).code, 1, outcome);
    }
    assert.equal((await wb(['test', '--dir', dir, '--strict'])).code, 0, '--strict alone is accepted with no warnings');
  });

  it('a workflow the server did not run (cap, deadline, rate limit) fails and is named', async () => {
    for (const why of ['cap', 'deadline', 'rate_limited']) {
      srv.sampleSkips.car_handover = why;
      const r = await wb(['test', '--env', 'dev', '--dir', dir, '--json'], withKey);
      assert.equal(r.code, 1, why);
      const j = JSON.parse(r.out);
      assert.equal(j.error.reason, 'tests_failed');
      assert.equal(j.samples[0].workflow, 'car_handover');
      assert.equal(j.samples[0].skipped, why);
      const human = await wb(['test', '--env', 'dev', '--dir', dir], withKey);
      assert.match(human.out, new RegExp(`FAIL not run by the server \\(${why}\\)`));
    }
  });

  it('a workflow whose run failed on the server fails the command and is named, with its code only', async () => {
    srv.sampleErrors.car_handover = 'internal';
    const r = await wb(['test', '--env', 'dev', '--dir', dir, '--json'], withKey);
    assert.equal(r.code, 1);
    const j = JSON.parse(r.out);
    assert.equal(j.error.reason, 'tests_failed');
    assert.equal(j.samples[0].workflow, 'car_handover');
    assert.equal(j.samples[0].errorCode, 'internal');
    const human = await wb(['test', '--env', 'dev', '--dir', dir], withKey);
    assert.match(human.out, /FAIL the server could not run it \(internal\)/);
  });
});
