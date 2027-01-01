import { describe, test } from 'node:test';
import { expect } from './test-expect.ts';
import { runFunction, stripPrototypeKeys } from './index.ts';

// Loosened view of SandboxResult so the tests can read `.error`/`.output` without narrowing first.
type Loose = { ok: boolean; output?: any; error?: any; durationMs: number };

describe('[functions] sandbox', () => {
  const run = (code: string, input: unknown = {}, limits = {}): Promise<Loose> =>
    runFunction({ code, input, now: '2026-09-27T10:00:00.000Z', limits });
  test('runs a pure function over JSON input', async () =>
    expect(await run('(input) => ({ total: input.lines.reduce((s, l) => s + l.qty * l.price, 0) })', { lines: [{ qty: 2, price: 3 }] })).toMatchObject({ ok: true, output: { total: 6 } }));
  test('thrown errors, syntax errors and non-functions are function_error', async () => {
    expect((await run('() => { throw new Error("boom") }')).error).toEqual({ code: 'function_error', message: 'boom' });
    expect((await run('() => {')).error.code).toBe('function_error');
    expect((await run('42')).error.message).toBe('Code must evaluate to a function');
    expect((await run('async () => 1')).error.message).toBe('Functions must be synchronous');
  });
  test('runaway loops and regex are interrupted', async () => {
    // The 100 ms deadline is wall-clock, so it fires on time even on a loaded box; what varies is setup and
    // teardown around it. Bound the total by the 100 ms budget plus slack that scales with a baseline call
    // measured in this same run, and retry once so a single scheduling stall cannot fail the test.
    let baselineMs = Infinity;
    for (let i = 0; i < 3; i++) baselineMs = Math.min(baselineMs, (await run('() => 1')).durationMs);
    const bound = 100 + 300 + Math.min(10 * baselineMs, 200);
    for (const code of ['() => { while (true) {} }', '() => /(a+)+$/.test("a".repeat(40) + "!")']) {
      let r = await run(code);
      if (r.durationMs >= bound) r = await run(code);
      expect(r.error?.code).toBe('function_timeout'); expect(r.durationMs).toBeLessThan(bound);
    }
  });
  test('memory and stack limits', async () => {
    // Memory, not CPU, is under test: a generous budget keeps the 100 ms CPU cap from winning the race under load.
    expect((await run('() => { const a = []; while (true) a.push(new Array(1e5).fill(1)); }', {}, { cpuMs: 5000 })).error?.code).toBe('function_error');
    expect((await run('() => { const f = () => f(); return f(); }')).error?.code).toBe('function_error');
  });
  test('output is plain JSON; prototype keys are stripped', async () => {
    expect((await run('() => JSON.parse(\'{"__proto__": {"x": 1}, "a": 1}\')')).output).toEqual({ a: 1 });
    expect(({} as any).x).toBeUndefined();
    expect((await run('() => ({ a: undefined, b: NaN })')).output).toEqual({ b: null });
    expect((await run('() => { const o = {}; o.o = o; return o; }')).error?.code).toBe('function_error');
    expect((await run('() => 1n')).error?.code).toBe('function_error');
    expect((await run('() => "x".repeat(2_000_000)')).error?.message).toBe('Output is larger than 1 MB');
  });

  // Additional cases beyond the plan snippet.
  test('the timeout message names the configured CPU budget', async () => {
    const r = await run('() => { while (true) {} }', {}, { cpuMs: 50 });
    expect(r.error).toEqual({ code: 'function_timeout', message: 'Function exceeded 50 ms' });
    expect((await run('() => { while (true) {} }')).error.message).toBe('Function exceeded 100 ms');
  });
  test('a thenable result is refused as asynchronous', async () =>
    expect((await run('() => ({ then(r) { r(1); } })')).error?.message).toBe('Functions must be synchronous'));
  test('undefined result is null, input is a copy, nested prototype keys are stripped', async () => {
    expect(await run('() => undefined')).toMatchObject({ ok: true, output: null });
    expect((await run('(input) => { input.a.b = 2; return input; }', { a: { b: 1 } })).output).toEqual({ a: { b: 2 } });
    expect((await run('() => JSON.parse(\'[{"constructor": {"prototype": {"y": 1}}, "prototype": 1, "k": {"__proto__": 1, "v": 2}}]\')')).output)
      .toEqual([{ k: { v: 2 } }]);
    expect(({} as any).y).toBeUndefined();
  });
  test('a thrown non-Error value is reported as a string', async () =>
    expect((await run('() => { throw "nope" }')).error).toEqual({ code: 'function_error', message: 'nope' }));
  test('the next call after a timeout succeeds', async () => {
    await run('() => { while (true) {} }');
    expect(await run('() => 1')).toMatchObject({ ok: true, output: 1 });
  });
  test('memory is capped per call and the next call after an overflow succeeds', async () => {
    // The error code proves the memory cap won against the 5000 ms CPU budget. The duration check guards against the
    // overflow being slow to detect; filling the heap is CPU work, so it stretches under load. Scale a 2000 ms bound
    // with a baseline call from this run (kept under the CPU budget) and retry once on a slow first attempt.
    const overflow = () => run('() => { const a = []; while (true) a.push(new Array(1e5).fill(1)); }', {}, { cpuMs: 5000 });
    let baselineMs = Infinity;
    for (let i = 0; i < 3; i++) baselineMs = Math.min(baselineMs, (await run('() => 1')).durationMs);
    const bound = Math.min(2000 + 50 * baselineMs, 4000);
    let r = await overflow();
    if (r.durationMs >= bound) r = await overflow();
    expect(r.error).toEqual({ code: 'function_error', message: 'out of memory' });
    expect(r.durationMs).toBeLessThan(bound);
    expect((await run('() => new Array(5e5).fill(1).length')).output).toBe(5e5);
    await run('() => { const f = () => f(); return f(); }');
    // Stack, not CPU, is under test: building 100,000 nested objects can pass 100 ms under load.
    expect((await run('() => JSON.stringify((function mk(n) { let o = {}, c = o; for (let i = 0; i < n; i++) c = c.a = {}; return o; })(100000))', {}, { cpuMs: 5000 })).error?.code)
      .toBe('function_error');
    expect(await run('(input) => input.n + 1', { n: 1 })).toMatchObject({ ok: true, output: 2 });
  });
  test('non-JSON input is a function_error', async () =>
    expect((await run('() => 1', { n: 1n })).error?.code).toBe('function_error'));
  test('stripPrototypeKeys does not pollute the host', () => {
    const polluted = JSON.parse('{"__proto__": {"z": 1}, "a": {"constructor": 1, "b": 1}}');
    const clean = stripPrototypeKeys(polluted) as any;
    expect(Object.keys(clean)).toEqual(['a']);
    expect(Object.keys(clean.a)).toEqual(['b']);
    expect(({} as any).z).toBeUndefined();
    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
  });
});
