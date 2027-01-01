import { FunctionPool } from './pool';

// Test-only: worker start-up and sandbox calls are slow on a loaded box, so the 5 s jest default trips before any sandbox limit does.
jest.setTimeout(60_000);

const NOW = '2026-09-28T00:00:00.000Z';
// Test-only: a result-expecting run gets a generous cpu limit so a loaded box cannot turn a slow success into function_timeout.
// The runaway call gets a long, finite limit (and a pool hard timeout beyond it), so a loaded box cannot time it out before the fast
// call settles; the production default timeout is covered by the parity and execute tests.
const ROOMY = { cpuMs: 10_000 };
const RUNAWAY_MS = 10_000;

describe('[functions] server pool', () => {
  let pool: FunctionPool;
  // `FunctionPool` passes its options through to the node host
  let longPool: FunctionPool;
  beforeAll(() => {
    pool = new FunctionPool();
    longPool = new FunctionPool({ hardTimeoutMs: RUNAWAY_MS * 2 } as ConstructorParameters<typeof FunctionPool>[0]);
  });
  afterAll(async () => {
    await pool?.onModuleDestroy();
    await longPool?.onModuleDestroy();
  });

  test('runs a function on a worker', async () => {
    await expect(pool.run({ code: '(i) => ({ n: i.n + 1 })', input: { n: 1 }, now: NOW, limits: ROOMY })).resolves.toMatchObject({ ok: true, output: { n: 2 } });
  });

  test('a runaway call does not block the pool', async () => {
    // warm every worker up so the timing below measures a call, not worker start-up
    await Promise.all(Array.from({ length: 4 }, () => longPool.run({ code: '() => 0', input: {}, now: NOW, limits: ROOMY })));
    const slow = longPool.run({ code: '() => { while (true) {} }', input: {}, now: NOW, limits: { cpuMs: RUNAWAY_MS } });
    let slowSettled = false;
    void slow.then(() => (slowSettled = true));
    const fast = await longPool.run({ code: '() => 1', input: {}, now: NOW, limits: ROOMY });
    expect(fast).toMatchObject({ ok: true, output: 1 });
    // the fast call is served while the runaway one still runs (a wall-clock bound flakes on a loaded box)
    expect(slowSettled).toBe(false);
    const s = await slow;
    expect(s.ok).toBe(false);
    expect(!s.ok && s.error.code).toBe('function_timeout');
    // the pool still serves calls after the runaway one
    await expect(longPool.run({ code: '() => 2', input: {}, now: NOW, limits: ROOMY })).resolves.toMatchObject({ ok: true, output: 2 });
  });
});
