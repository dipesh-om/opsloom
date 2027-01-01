import { reportFailedOnInfra } from './infra-report';

// #967: a deploy tells a function whose tests fail from a runner that could not run them (a worker that did not start, a call that waited too long).
const pass = { name: 'a', ok: true, durationMs: 1 };
const fail = { name: 'b', ok: false, diff: 'x', durationMs: 1 };
const infra = { name: 'c', ok: false, error: { code: 'function_error', message: 'Function worker did not start within 15000 ms', infra: true }, durationMs: 0 };

describe('[functions] reportFailedOnInfra', () => {
  it('is true when a failed test never ran because the runner failed', () => {
    expect(reportFailedOnInfra({ ok: false, results: [pass, infra] })).toBe(true);
  });
  it('is false for a test that ran and failed, a passing report, and an error of the function itself', () => {
    expect(reportFailedOnInfra({ ok: false, results: [pass, fail] })).toBe(false);
    expect(reportFailedOnInfra({ ok: true, results: [pass] })).toBe(false);
    expect(reportFailedOnInfra({ ok: false, results: [{ ...fail, error: { code: 'function_timeout', message: 'Function exceeded 1000 ms' } }] })).toBe(false);
  });
  it('is false when one test ran and failed and another hit the runner: the function fails its tests', () => {
    expect(reportFailedOnInfra({ ok: false, results: [fail, infra] })).toBe(false);
  });
});
