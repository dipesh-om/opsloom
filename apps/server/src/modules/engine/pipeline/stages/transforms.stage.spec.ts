import type { FunctionTransform as Transform, RuleTransform } from '@wb/types';
import type { PipelineContext } from '../pipeline-context';
import { transformsStage } from './transforms.stage';

// Task 11 stage 4b, unit level, with a fake FunctionsService. The database side is in transition_pipeline.int-spec.ts.

const fn = { functionId: 'f1', versionId: 'v1', bindings: [] };
const tf = (key: string, map: Transform['map'], over: Partial<Transform> = {}): Transform => ({ key, function: fn, map, ...over });

const COLUMNS = new Map<string, unknown>([
  ['risk_score', { key: 'risk_score', type: 'number', isSystem: false, deletedAt: null, hidden: false }],
  ['stage', { key: 'stage', type: 'status', isSystem: false, deletedAt: null, hidden: false }],
  ['created_at', { key: 'created_at', type: 'created_at', isSystem: true, deletedAt: null, hidden: false }],
]);

function ctxWith(o: { transforms: Transform[]; invoke: jest.Mock; dryRun?: boolean; bound?: boolean; columns?: Record<string, unknown>; context?: Record<string, unknown> }): PipelineContext {
  return {
    ctx: { workspaceId: 'w', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: [], attributes: {} } },
    run: { id: 'run1', run_no: '1', status: 'running', context: {}, depth: 0, correlation_key: null, started_by: 'u', parent_run_id: null, row_id: o.bound === false ? null : 'row1', table_id: o.bound === false ? null : 't1' },
    version: { workflow: { key: 'po' }, version: { runVariablesSchema: null } },
    transition: { key: 'approve', transforms: o.transforms, read_as: 'workflow', checks: [] },
    table: o.bound === false ? null : { table: { id: 't1' }, columnsByKey: COLUMNS },
    request: { input: {}, ...(o.dryRun ? { dryRun: true } : {}) },
    input: { risk_score: 999 },
    values: { columns: { risk_score: 999, ...(o.columns ?? {}) }, context: { ...(o.context ?? {}) } },
    calls: { credit: { limit: 5 } },
    steps: [],
    warnings: [],
    services: { functions: { invoke: o.invoke } },
  } as unknown as PipelineContext;
}

describe('[engine] function transforms (stage 4b)', () => {
  test('no transforms: one skipped step', async () => {
    const p = ctxWith({ transforms: [], invoke: jest.fn() });
    await transformsStage(p);
    expect(p.steps).toEqual([{ stage: 'transforms', status: 'skipped', durationMs: 0 }]);
  });

  test('output is mapped into a column and a run path; a forged input of the same column is overridden', async () => {
    const invoke = jest.fn(async (..._args: unknown[]) => ({ ok: true, output: { score: 42, note: 'n', ignored: 1 }, durationMs: 1 }));
    const p = ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' }, note: { run: 'risk.note' } })], invoke });
    await transformsStage(p);
    expect(p.values.columns).toEqual({ risk_score: 42 });
    expect(p.values.context).toEqual({ risk: { note: 'n' } });
    expect(p.steps).toEqual([expect.objectContaining({ stage: 'transforms', key: 'risk', status: 'passed' })]);
    const [ctx, ref, opts] = invoke.mock.calls[0] as unknown as [unknown, unknown, Record<string, unknown>];
    expect(ref).toEqual(fn);
    expect(opts).toMatchObject({
      context: 'transform',
      runId: 'run1',
      rowRef: { tableId: 't1', rowId: 'row1' },
      env: { row: { tableId: 't1', rowId: 'row1' }, form: { risk_score: 999 }, calls: { credit: { limit: 5 } }, readAs: 'workflow', readAsTables: ['t1'] },
    });
    expect(opts).not.toHaveProperty('audit');
    expect(ctx).toBeDefined();
  });

  test('a mapped column is cleared of the caller value even when the function returns nothing for it', async () => {
    const invoke = jest.fn(async () => ({ ok: true, output: {}, durationMs: 1 }));
    const p = ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' } })], invoke });
    await transformsStage(p);
    expect(p.values.columns).toEqual({});
  });

  test('dryRun writes no audit row', async () => {
    const invoke = jest.fn(async (..._args: unknown[]) => ({ ok: true, output: { score: 1 }, durationMs: 1 }));
    await transformsStage(ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' } })], invoke, dryRun: true }));
    expect(invoke.mock.calls[0][2]).toMatchObject({ audit: false });
  });

  test("the function's failure codes are 422 errors of the same code, with a step", async () => {
    for (const code of ['function_error', 'function_timeout', 'type_mismatch'] as const) {
      const invoke = jest.fn(async () => ({ ok: false, error: { code, message: 'nope' }, durationMs: 1 }));
      const p = ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' } })], invoke });
      await expect(transformsStage(p)).rejects.toMatchObject({ code, message: expect.stringContaining('nope') });
      expect(p.steps.at(-1)).toMatchObject({ stage: 'transforms', key: 'risk', status: 'failed' });
    }
  });

  test('a non-object output is type_mismatch', async () => {
    const invoke = jest.fn(async () => ({ ok: true, output: 5, durationMs: 1 }));
    await expect(transformsStage(ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' } })], invoke }))).rejects.toMatchObject({ code: 'type_mismatch' });
  });

  test('a target that is not a writable column fails closed before any function runs (status, system, unknown, standalone)', async () => {
    for (const [target, bound] of [['stage', true], ['created_at', true], ['nope', true], ['risk_score', false]] as const) {
      const invoke = jest.fn();
      const p = ctxWith({ transforms: [tf('risk', { score: { column: target } })], invoke, bound });
      await expect(transformsStage(p)).rejects.toMatchObject({ code: 'invalid_definition', details: { problems: [expect.objectContaining({ code: 'unknown_column' })] } });
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  test('a hidden_column binding error is generic', async () => {
    const { PlatformError } = await import('../../../../common/errors');
    const invoke = jest.fn(async () => Promise.reject(new PlatformError('hidden_column', 'column secret is hidden')));
    const err = await transformsStage(ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' } })], invoke })).catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'function_error' });
    expect((err as Error).message).not.toContain('secret');
  });

  test('a {run: path} target is cleared of the caller value even when the function returns nothing for it', async () => {
    const invoke = jest.fn(async () => ({ ok: true, output: {}, durationMs: 1 }));
    const p = ctxWith({ transforms: [tf('risk', { note: { run: 'risk.note' } })], invoke, context: { risk: { note: 'forged', keep: 1 }, other: 2 } });
    await transformsStage(p);
    expect(p.values.context).toEqual({ risk: { keep: 1 }, other: 2 });
  });

  test('every other PlatformError of invoke is function_error "could not run"; timeout and type_mismatch keep their codes', async () => {
    const { PlatformError } = await import('../../../../common/errors');
    for (const code of ['not_found', 'forbidden', 'bad_request', 'conflict'] as const) {
      const invoke = jest.fn(async () => Promise.reject(new PlatformError(code, 'reason here')));
      const err = await transformsStage(ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' } })], invoke })).catch((e: Error) => e);
      expect(err).toMatchObject({ code: 'function_error', message: 'Transform "risk" could not run: reason here' });
    }
    for (const code of ['function_timeout', 'type_mismatch'] as const) {
      const invoke = jest.fn(async () => Promise.reject(new PlatformError(code, 'kept')));
      await expect(transformsStage(ctxWith({ transforms: [tf('risk', { score: { column: 'risk_score' } })], invoke }))).rejects.toMatchObject({ code });
    }
  });
});

// ----------------------------------------------------------------------------------------------- rule transforms (Task 56)

const REFUND = {
  kind: 'decision_table',
  inputs: { days: { type: 'number', required: true }, paid: { type: 'number', required: true } },
  params: {},
  body: {
    hitPolicy: 'first',
    inputs: [{ name: 'days', expr: { var: 'days' } }, { name: 'paid', expr: { var: 'paid' } }],
    outputs: [{ name: 'allowed', type: 'boolean' }, { name: 'amount', type: 'number' }],
    rows: [{ tests: [{ '<=': [30] }, { '>': [0] }], outputs: [true, 100] }],
    default: [false, 0],
  },
  output: { type: { record: { allowed: 'boolean', amount: 'number' } } },
  tests: [],
};
const sourceOf = (def: unknown = REFUND) => ({
  resolve: (key: string) => (key === 'deposit_refund' ? ({ key, versionNo: 1, definition: def } as never) : null),
  exists: (key: string) => key === 'deposit_refund',
});
const rt = (over: Partial<RuleTransform> = {}): RuleTransform => ({
  key: 'refund',
  rule: 'deposit_refund',
  inputs: { days: { input: 'days' }, paid: { column: 'risk_score' } },
  map: { allowed: { run: 'refund.allowed' }, amount: { run: 'refund.amount' } },
  ...over,
});
function ruleCtx(x: RuleTransform, input: Record<string, unknown>, source: unknown = sourceOf()): PipelineContext {
  const p = ctxWith({ transforms: [x as never], invoke: jest.fn() });
  Object.assign(p, { input, rowValues: { risk_score: 80 }, ruleEnv: { rules: source, asOf: '2026-10-03', tz: null, traces: [] } });
  return p;
}

describe('[rules] rule transforms (stage 4b)', () => {
  test('[rules] a rule transform maps {allowed, amount} and exposes the output as transforms.<key>', async () => {
    const p = ruleCtx(rt(), { days: 10 });
    await transformsStage(p);
    expect(p.values.context).toEqual({ refund: { allowed: true, amount: 100 } });
    expect(p.transformOutputs).toEqual({ refund: { allowed: true, amount: 100 } });
    expect(p.steps).toEqual([expect.objectContaining({ stage: 'transforms', key: 'refund', status: 'passed' })]);
    expect(p.ruleEnv?.traces).toHaveLength(1);
  });

  test('[rules] the default row answers a refund that is not allowed', async () => {
    const p = ruleCtx(rt(), { days: 45 });
    await transformsStage(p);
    expect(p.transformOutputs).toEqual({ refund: { allowed: false, amount: 0 } });
  });

  test('[rules] inputs come from const, run, actor, calls, earlier transforms and expr', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const sum = {
      kind: 'decision_table',
      inputs: Object.fromEntries(names.map((n) => [n, { type: 'number', required: true }])),
      params: {},
      body: { hitPolicy: 'first', inputs: [{ name: 'total', expr: { '+': names.map((n) => ({ var: n })) } }], outputs: [{ name: 'ok', type: 'boolean' }, { name: 'n', type: 'number' }], rows: [{ tests: [{ '==': [18] }], outputs: [true, 1] }], default: [false, 0] },
      output: { type: { record: { ok: 'boolean', n: 'number' } } },
      tests: [],
    };
    const x = rt({ inputs: { a: { const: 1 }, b: { run: 'n' }, c: { actor: 'attributes.k' }, d: { calls: 'credit.limit' }, e: { transforms: 'prev.v' }, f: { expr: { '+': [1, 1] } } }, map: {} });
    const p = ruleCtx(x, {}, sourceOf(sum));
    Object.assign(p.run, { context: { n: 2 } });
    Object.assign(p, { transformOutputs: { prev: { v: 5 } } });
    (p.ctx.actor as unknown as { attributes: Record<string, unknown> }).attributes = { k: 3 };
    await transformsStage(p);
    expect(p.transformOutputs).toEqual({ prev: { v: 5 }, refund: { ok: true, n: 1 } });
  });

  test('[rules] a rule error is 422 rule_error with the transform and the errors', async () => {
    const p = ruleCtx(rt(), {});
    const err = await transformsStage(p).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rule_error', details: { transform: 'refund', errors: [expect.objectContaining({ code: 'missing_input' })] } });
    expect(p.steps.at(-1)).toMatchObject({ stage: 'transforms', key: 'refund', status: 'failed' });
  });

  test('[rules] rule_error details carry codes and paths, never an evaluator message that quotes an input value', async () => {
    const err = await transformsStage(ruleCtx(rt(), { days: 'secret-value' })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rule_error' });
    expect(JSON.stringify(err)).not.toContain('secret-value');
    const d = (err as { details: { errors: Record<string, unknown>[] } }).details;
    expect(d.errors.length).toBeGreaterThan(0);
    for (const e of d.errors) expect(Object.keys(e)).not.toContain('message');
  });

  test('[rules] a rule that is not in force, a code rule and a {link} input are rule_error', async () => {
    await expect(transformsStage(ruleCtx(rt({ rule: 'nope' }), { days: 1 }))).rejects.toMatchObject({ code: 'rule_error' });
    await expect(transformsStage(ruleCtx(rt(), { days: 1 }, sourceOf({ ...REFUND, kind: 'code' })))).rejects.toMatchObject({ code: 'rule_error', message: expect.stringContaining('code rule') });
    await expect(transformsStage(ruleCtx(rt({ inputs: { days: { link: 'l', column: 'c' } as never, paid: { const: 1 } } }), {}))).rejects.toMatchObject({ code: 'rule_error', message: expect.stringContaining('linked row') });
  });

  test('[rules] no rule environment is a rule_error, not a crash', async () => {
    const p = ruleCtx(rt(), { days: 1 });
    Object.assign(p, { ruleEnv: undefined });
    await expect(transformsStage(p)).rejects.toMatchObject({ code: 'rule_error' });
  });

  test('[rules] asOf reads another date and asks for that source', async () => {
    const sourceAt = jest.fn(async () => sourceOf());
    const p = ruleCtx(rt({ asOf: { input: 'on' } }), { days: 5, on: '2026-01-15' });
    Object.assign(p.ruleEnv!, { sourceAt });
    await transformsStage(p);
    expect(sourceAt).toHaveBeenCalledWith([{ key: 'deposit_refund' }], '2026-01-15');
    expect(p.transformOutputs).toEqual({ refund: { allowed: true, amount: 100 } });
  });
});

describe('[rules] rule transform asOf values', () => {
  test('[rules] an asOf source that is present but not a date is rule_error; a missing or null one means today', async () => {
    const bad = ruleCtx(rt({ asOf: { input: 'on' } }), { days: 5, on: 'next tuesday' });
    await expect(transformsStage(bad)).rejects.toMatchObject({ code: 'rule_error' });
    const sourceAt = jest.fn(async () => sourceOf());
    for (const input of [{ days: 5 }, { days: 5, on: null }]) {
      const p = ruleCtx(rt({ asOf: { input: 'on' } }), input);
      Object.assign(p.ruleEnv!, { sourceAt });
      await transformsStage(p);
      expect(p.transformOutputs).toEqual({ refund: { allowed: true, amount: 100 } });
    }
    expect(sourceAt).not.toHaveBeenCalled();
  });
});
