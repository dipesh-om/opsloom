import type { FunctionVersion, TypeSchema } from '@wb/types';
import { FunctionPool } from './pool';
import { firstDiff, runTests } from './tests-runner';

// Test-only: worker start-up and sandbox calls are slow on a loaded box, so the 5 s jest default trips before any sandbox limit does.
jest.setTimeout(60_000);

const NOW = '2026-09-28T00:00:00.000Z';
const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };

function version(over: Partial<FunctionVersion> = {}): FunctionVersion {
  return {
    id: 'v1',
    functionId: 'fn1',
    version: 1,
    status: 'draft',
    inputSchema: obj,
    outputSchema: obj,
    code: '(i) => ({})',
    tests: [],
    publishedAt: null,
    ...over,
  };
}

describe('[functions] firstDiff', () => {
  test('undefined when deep-equal', () => {
    expect(firstDiff({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2] })).toBeUndefined();
  });
  test('reports the first differing top-level path', () => expect(firstDiff({ score: 30 }, { score: 40 })).toBe('score'));
  test('reports a nested path with an array index', () => {
    expect(firstDiff({ a: { b: [0, 1] } }, { a: { b: [0, 2] } })).toBe('a.b.1');
  });
  test('a root type mismatch is the empty path', () => expect(firstDiff(1, { a: 1 })).toBe(''));
});

/**
 * Test-only: a pool whose worker hard timeout is generous and whose runs get a generous cpu limit, so a loaded box cannot turn a
 * slow success into function_timeout. `FunctionPool` passes its options through to the node host; production keeps the defaults.
 */
const ROOMY_MS = 10_000;
class RoomyPool extends FunctionPool {
  constructor() {
    super({ hardTimeoutMs: ROOMY_MS * 2 } as ConstructorParameters<typeof FunctionPool>[0]);
  }
  override run(req: Parameters<FunctionPool['run']>[0]): ReturnType<FunctionPool['run']> {
    return super.run({ ...req, limits: { cpuMs: ROOMY_MS, ...req.limits } });
  }
}

describe('[functions] runTests', () => {
  let pool: FunctionPool;
  beforeAll(() => {
    pool = new RoomyPool();
  });
  afterAll(() => pool.onModuleDestroy());

  test('fixtures stand in for binding values and are merged into the input', async () => {
    const v = version({
      code: '(i) => ({ score: i.vendor.values.rating * 10 })',
      tests: [
        { name: 'uses lookup fixture', input: {}, fixtures: { vendor: { id: 'v', displayId: 'V-1', version: 1, values: { rating: 4 } } }, expect: { score: 40 } },
      ],
    });
    const report = await runTests(v, pool, NOW);
    expect(report).toMatchObject({ ok: true, results: [{ name: 'uses lookup fixture', ok: true, output: { score: 40 } }] });
  });

  test('a failing case reports the first differing path', async () => {
    const v = version({ code: '(i) => ({ score: 1 })', tests: [{ name: 'wrong', input: {}, expect: { score: 2 } }] });
    const report = await runTests(v, pool, NOW);
    expect(report.ok).toBe(false);
    expect(report.results[0]).toMatchObject({ name: 'wrong', ok: false, diff: 'score' });
  });

  test('expect {$error: code} passes when that error occurs, and fails otherwise', async () => {
    const numSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { n: { type: 'number', 'x-wb-type': 'number' } }, required: ['n'] };
    const v = version({
      inputSchema: numSchema,
      code: '(i) => ({})',
      tests: [
        { name: 'bad input', input: { n: 'x' }, expect: { $error: 'type_mismatch' } },
        { name: 'unexpectedly ok', input: { n: 1 }, expect: { $error: 'function_error' } },
      ],
    });
    const report = await runTests(v, pool, NOW);
    expect(report.results[0]).toMatchObject({ name: 'bad input', ok: true, error: { code: 'type_mismatch' } });
    expect(report.results[1]).toMatchObject({ name: 'unexpectedly ok', ok: false });
  });

  test('report.ok is false when any case fails', async () => {
    const v = version({
      code: '(i) => ({ n: 1 })',
      tests: [
        { name: 'passes', input: {}, expect: { n: 1 } },
        { name: 'fails', input: {}, expect: { n: 2 } },
      ],
    });
    const report = await runTests(v, pool, NOW);
    expect(report.ok).toBe(false);
    expect(report.results.map((r) => r.ok)).toEqual([true, false]);
  });
});
