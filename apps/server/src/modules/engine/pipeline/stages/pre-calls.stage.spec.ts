import type { ExecuteResult, PreCall } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import type { PipelineContext } from '../pipeline-context';
import { preCallsStage } from './pre-calls.stage';

// Task 11 stage 4, unit level: a fake executor and ledger. The database side (integration_calls reuse, dry run then submit)
// is in test/integration/transition_pipeline.int-spec.ts.

const pre = (over: Partial<PreCall> = {}): PreCall => ({
  key: 'credit',
  operation: 'erp.credit',
  inputs: { vendor: '{{row.vendor}}', amount: '{{input.amount}}' },
  map: { limit: '$.body.limit' },
  pass: { '==': [{ var: 'body.ok' }, true] },
  message: 'Credit check failed',
  timeoutMs: 1000,
  maxAgeMinutes: 10,
  ...over,
});
const result = (over: Partial<ExecuteResult> = {}): ExecuteResult => ({ call_id: 'call1', ok: true, status: 200, output: { ok: true, limit: 500 }, error: null, ...over });

function ctxWith(o: { pre?: PreCall[]; execute?: jest.Mock; readOnly?: boolean | null; reusable?: unknown; signal?: AbortSignal }): { p: PipelineContext; execute: jest.Mock; findReusable: jest.Mock } {
  const execute = o.execute ?? jest.fn(async () => result());
  const findReusable = jest.fn(async () => o.reusable ?? null);
  const p = {
    ctx: { workspaceId: 'w', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: ['member'], attributes: {} } },
    run: { id: 'run1', run_no: '1', status: 'running', context: {}, depth: 0, correlation_key: null, started_by: 'u', parent_run_id: null, row_id: 'row1', table_id: 't1' },
    version: { workflow: { id: 'wf1', key: 'po' } },
    transition: { key: 'approve', pre_calls: o.pre ?? [pre()], checks: [], read_as: 'actor' },
    row: null,
    rowValues: { vendor: 'ACME' },
    table: { table: { id: 't1' } },
    trigger: 'user',
    request: { input: { amount: 7 } },
    interactive: true,
    seen: { rowVersion: 1, lockVersion: 0 },
    input: { amount: 7 },
    values: { columns: {}, context: {} },
    calls: {},
    steps: [],
    warnings: [],
    fromStateKey: 'review',
    toStateKey: 'done',
    ...(o.signal ? { signal: o.signal } : {}),
    services: {
      integrations: { execute },
      callLedger: { operation: jest.fn(async () => (o.readOnly === null ? null : { readOnly: o.readOnly ?? true })), findReusable },
    },
  } as unknown as PipelineContext;
  return { p, execute, findReusable };
}

const failed = async (p: PipelineContext): Promise<PlatformError> => (await preCallsStage(p).catch((e: unknown) => e)) as PlatformError;

describe('[engine] pre-transition API checks (stage 4)', () => {
  test('no pre-calls: one skipped step', async () => {
    const { p } = ctxWith({ pre: [] });
    await preCallsStage(p);
    expect(p.steps).toEqual([{ stage: 'pre_calls', status: 'skipped', durationMs: 0 }]);
  });

  test('renders inputs over {row,input}, calls execute as pre_call with rowRef, runId and the capped timeout, fills calls', async () => {
    const { p, execute } = ctxWith({ pre: [pre({ timeoutMs: 10_000 })] });
    await preCallsStage(p);
    expect(execute).toHaveBeenCalledTimes(1);
    const [callCtx, call] = execute.mock.calls[0];
    expect(callCtx.actor).toEqual({ kind: 'workflow', userId: null, workflowId: 'wf1', roles: [], attributes: {} });
    expect(call).toEqual({ operation: 'erp.credit', inputs: { vendor: 'ACME', amount: 7 }, context: 'pre_call', rowRef: { tableId: 't1', rowId: 'row1' }, runId: 'run1', timeoutMs: 10_000, requireReadOnly: true });
    expect(p.calls).toEqual({ credit: { limit: 500 } });
    expect(p.steps).toEqual([expect.objectContaining({ stage: 'pre_calls', key: 'credit', status: 'passed', callId: 'call1' })]);
  });

  test('a dry run says its pre-call was a declared read-only call (also when reused); a real run adds nothing', async () => {
    const dry = ctxWith({});
    (dry.p.request as { dryRun?: boolean }).dryRun = true;
    await preCallsStage(dry.p);
    expect(dry.p.steps).toEqual([expect.objectContaining({ status: 'passed', message: 'dry run: declared read-only call' })]);
    const reused = ctxWith({ reusable: { callId: 'old', status: 200, output: { ok: true, limit: 1 } } });
    (reused.p.request as { dryRun?: boolean }).dryRun = true;
    await preCallsStage(reused.p);
    expect(reused.p.steps).toEqual([expect.objectContaining({ message: 'dry run: declared read-only call, reused', callId: 'old' })]);
    const real = ctxWith({});
    await preCallsStage(real.p);
    expect(real.p.steps[0]).not.toHaveProperty('message');
  });

  test('a false pass, a failed call and a refusal are precheck_failed {key, message}', async () => {
    const falsePass = ctxWith({ execute: jest.fn(async () => result({ output: { ok: false, limit: 0 } })) });
    expect(await failed(falsePass.p)).toMatchObject({ code: 'precheck_failed', message: 'Credit check failed', details: { key: 'credit', message: 'Credit check failed' } });
    expect(falsePass.p.steps.at(-1)).toMatchObject({ stage: 'pre_calls', key: 'credit', status: 'failed', callId: 'call1' });
    expect(falsePass.p.calls).toEqual({});

    const down = ctxWith({ execute: jest.fn(async () => result({ ok: false, status: 503, output: null, error: 'upstream down' })) });
    expect(await failed(down.p)).toMatchObject({ code: 'precheck_failed', details: { key: 'credit', message: 'Credit check failed' } });
    expect(down.p.steps.at(-1)).toMatchObject({ status: 'failed', message: 'upstream status 503' });

    const refused = ctxWith({ execute: jest.fn(async () => Promise.reject(new PlatformError('bad_request', 'bad inputs'))) });
    expect(await failed(refused.p)).toMatchObject({ code: 'precheck_failed', details: { key: 'credit', message: 'Credit check failed' } });
  });

  test('an executor refusal never speaks to the user in its own words; circuit_open and rate_limited pass through', async () => {
    const off = ctxWith({ execute: jest.fn(async () => Promise.reject(new PlatformError('precheck_failed', 'executor words'))) });
    expect(await failed(off.p)).toMatchObject({ code: 'precheck_failed', message: 'Credit check failed', details: { key: 'credit', message: 'Credit check failed' } });
    for (const code of ['circuit_open', 'rate_limited'] as const) {
      const c = ctxWith({ execute: jest.fn(async () => Promise.reject(new PlatformError(code, 'x'))) });
      expect(await failed(c.p)).toMatchObject({ code });
    }
    const bug = ctxWith({ execute: jest.fn(async () => Promise.reject(new Error('boom'))) });
    expect(await failed(bug.p)).toMatchObject({ message: 'boom' });
    expect((await failed(bug.p)) instanceof PlatformError).toBe(false);
  });

  test('a call that never answers is given up on shortly after timeoutMs', async () => {
    const never = ctxWith({ pre: [pre({ timeoutMs: 100 })], execute: jest.fn(() => new Promise<ExecuteResult>(() => undefined)) });
    const t0 = Date.now();
    expect(await failed(never.p)).toMatchObject({ code: 'precheck_failed', details: { key: 'credit' } });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  test('the pipeline abort signal stops the wait (pipeline_timeout)', async () => {
    const ac = new AbortController();
    const c = ctxWith({ execute: jest.fn(() => new Promise<ExecuteResult>(() => undefined)), signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    expect(await failed(c.p)).toMatchObject({ code: 'pipeline_timeout' });
    const pre1 = ctxWith({ signal: AbortSignal.abort() });
    expect(await failed(pre1.p)).toMatchObject({ code: 'pipeline_timeout' });
    expect(pre1.execute).not.toHaveBeenCalled();
  });

  test('a non read-only or unknown operation is refused before any call', async () => {
    const ro = ctxWith({ readOnly: false });
    expect(await failed(ro.p)).toMatchObject({ code: 'precheck_failed', message: 'operation is not read-only', details: { key: 'credit', message: 'operation is not read-only' } });
    const unknown = ctxWith({ readOnly: null });
    expect(await failed(unknown.p)).toMatchObject({ code: 'precheck_failed', details: { key: 'credit' } });
    expect(ro.execute).not.toHaveBeenCalled();
    expect(unknown.execute).not.toHaveBeenCalled();
  });

  test('a reusable earlier call answers without executing: step message reused with its callId; pass and map still apply', async () => {
    const { p, execute, findReusable } = ctxWith({ reusable: { callId: 'old1', status: 200, output: { ok: true, limit: 9 } } });
    await preCallsStage(p);
    expect(execute).not.toHaveBeenCalled();
    expect(findReusable).toHaveBeenCalledWith(expect.anything(), { runId: 'run1', operation: 'erp.credit', inputs: { vendor: 'ACME', amount: 7 }, maxAgeMinutes: 10 });
    expect(p.calls).toEqual({ credit: { limit: 9 } });
    expect(p.steps).toEqual([expect.objectContaining({ status: 'passed', message: 'reused', callId: 'old1' })]);
    // reuse does not skip the pass rule
    const bad = ctxWith({ reusable: { callId: 'old2', status: 200, output: { ok: false } } });
    expect(await failed(bad.p)).toMatchObject({ code: 'precheck_failed' });
  });

  test('pre-calls run in order and stop at the first failure; a later one does not run', async () => {
    const execute = jest.fn(async (_c: unknown, call: { operation: string }) => (call.operation === 'erp.a' ? result({ call_id: 'a', output: { ok: false } }) : result({ call_id: 'b' })));
    const { p } = ctxWith({ pre: [pre({ key: 'a', operation: 'erp.a' }), pre({ key: 'b', operation: 'erp.b' })], execute });
    expect(await failed(p)).toMatchObject({ details: { key: 'a' } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  test('a pre-call key that is __proto__ stays data in calls', async () => {
    const { p } = ctxWith({ pre: [pre({ key: '__proto__' })] });
    await preCallsStage(p);
    expect(Object.keys(p.calls)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(p.calls)).toBe(Object.prototype);
  });

  test('a hostile executor message (URL, host) never reaches a step or the 422; reasons are fixed classes', async () => {
    const hostile = 'connect ECONNREFUSED http://10.0.0.5:8080/internal?token=abc';
    const cases: [jest.Mock, string][] = [
      [jest.fn(async () => result({ ok: false, status: 502, output: null, error: hostile })), 'upstream status 502'],
      [jest.fn(async () => result({ ok: false, status: null, output: null, error: 'timeout' })), 'timeout'],
      [jest.fn(async () => Promise.reject(new PlatformError('bad_request', hostile))), 'refused (bad_request)'],
      [jest.fn(async () => Promise.reject(new PlatformError('precheck_failed', hostile))), 'refused (precheck_failed)'],
      [jest.fn(async () => Promise.reject(new Error(hostile))), 'internal error'],
    ];
    for (const [execute, reason] of cases) {
      const c = ctxWith({ execute });
      const err = await failed(c.p);
      expect(c.p.steps.at(-1)).toMatchObject({ status: 'failed', message: reason });
      expect(JSON.stringify(c.p.steps)).not.toMatch(/10\.0\.0\.5|ECONNREFUSED|token/);
      if (err instanceof PlatformError && err.code === 'precheck_failed') expect(JSON.stringify([err.message, err.details])).not.toMatch(/10\.0\.0\.5|ECONNREFUSED|token/);
    }
    const noAnswer = ctxWith({ pre: [pre({ timeoutMs: 50 })], execute: jest.fn(() => new Promise<ExecuteResult>(() => undefined)) });
    await failed(noAnswer.p);
    expect(noAnswer.p.steps.at(-1)).toMatchObject({ message: 'timeout' });
    const falsePass = ctxWith({ execute: jest.fn(async () => result({ output: { ok: false } })) });
    await failed(falsePass.p);
    expect(falsePass.p.steps.at(-1)).toMatchObject({ message: 'pass rule false' });
  });

  test('inputs render with renderInputs: a literal "$.5 fee" stays text, {{path}} keeps types, __proto__ keys stay data', async () => {
    const inputs = JSON.parse('{"fee":"$.5 fee","path":"$.row.vendor","vendor":"{{row.vendor}}","amount":"{{input.amount}}","__proto__":{"x":"{{row.vendor}}"}}');
    const { p, execute } = ctxWith({ pre: [pre({ inputs })] });
    await preCallsStage(p);
    const sent = execute.mock.calls[0][1].inputs as Record<string, unknown>;
    expect(sent.fee).toBe('$.5 fee');
    expect(sent.path).toBe('$.row.vendor');
    expect(sent.vendor).toBe('ACME');
    expect(sent.amount).toBe(7);
    expect(Object.keys(sent)).toContain('__proto__');
    expect(Object.getPrototypeOf(sent)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(sent, '__proto__')?.value).toEqual({ x: 'ACME' });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  test('a non-finite timeoutMs falls back to the default (10 s) instead of NaN', async () => {
    const { p, execute } = ctxWith({ pre: [pre({ timeoutMs: Number.NaN })] });
    await preCallsStage(p);
    expect(execute.mock.calls[0][1].timeoutMs).toBe(10_000);
  });
});
