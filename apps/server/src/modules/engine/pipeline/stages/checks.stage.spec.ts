import type { CheckFailure, NamedCheck } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import type { PipelineContext } from '../pipeline-context';
import type { EngineRuleEnv } from '../../rule-support';
import { checkRoot, checksStage, functionEnv, evaluateCheck, ruleCheckBlocks, ruleReadsCalls, splitChecks } from './checks.stage';

// Task 10: named checks, unit level. Rules run through the engine's own evaluator; function checks through a fake
// FunctionsService. The stage order against the database is in test/integration/transition_pipeline.int-spec.ts.

const OK = { '==': [1, 1] };
const NOT_OK = { '==': [1, 2] };

/** `chk('a', false, 'block')`: a rule check that fails; a rule object is used as given. */
const chk = (key: string, rule: boolean | object, severity: 'block' | 'warn' = 'block'): NamedCheck => ({
  key,
  label: `Label ${key}`,
  rule: (typeof rule === 'boolean' ? (rule ? OK : NOT_OK) : rule) as NamedCheck['rule'],
  message: `${key} failed`,
  severity,
});
const fnChk = (key: string, bindings: { name: string; kind: 'calls' | 'row' }[] = []): NamedCheck => ({
  key,
  label: `Fn ${key}`,
  function: { functionId: 'f1', versionId: 'v1', bindings },
  message: `${key} failed`,
  severity: 'block',
});

function ctxWith(o: { ruleEnv?: EngineRuleEnv; checks: NamedCheck[]; confirmWarnings?: boolean; interactive?: boolean; invoke?: jest.Mock; calls?: Record<string, unknown>; readAs?: string; unmanaged?: jest.Mock }): PipelineContext {
  return {
    ctx: { workspaceId: 'w', requestId: 'r', actor: { kind: 'user', userId: 'u', roles: ['member'], attributes: {} } },
    run: { id: 'run1', run_no: '1', status: 'running', context: { amount: 5 }, depth: 0, correlation_key: null, started_by: 'u', parent_run_id: null, row_id: null, table_id: null },
    version: { workflow: { key: 'po' } },
    transition: { key: 'approve', checks: o.checks, read_as: o.readAs ?? 'actor' },
    row: null,
    rowValues: { amount: 10 },
    table: null,
    trigger: 'user',
    request: { input: {}, confirmWarnings: o.confirmWarnings },
    interactive: o.interactive ?? true,
    seen: { rowVersion: null, lockVersion: 0 },
    input: {},
    values: { columns: {}, context: {} },
    calls: o.calls ?? {},
    steps: [],
    warnings: [] as CheckFailure[],
    fromStateKey: 'review',
    toStateKey: 'done',
    services: { functions: { invoke: o.invoke ?? jest.fn() }, ...(o.unmanaged ? { readsUnmanagedTable: o.unmanaged } : {}) },
    ...(o.ruleEnv ? { ruleEnv: o.ruleEnv } : {}),
  } as unknown as PipelineContext;
}

describe('[engine] named checks', () => {
  test('every blocking failure is returned together, in check order; warnings separately', async () => {
    const p = ctxWith({ checks: [chk('a', false), chk('b', true), chk('c', false), chk('w', false, 'warn')] });
    await expect(checksStage(p, 'pre')).rejects.toMatchObject({
      code: 'checks_failed',
      details: { failures: [expect.objectContaining({ key: 'a', message: 'a failed' }), expect.objectContaining({ key: 'c' })] },
    });
    const err = (await checksStage(p, 'pre').catch((e: unknown) => e)) as PlatformError;
    expect((err.details as { failures: CheckFailure[] }).failures.map((f) => f.key)).toEqual(['a', 'c']);
    expect(p.steps.at(0)).toMatchObject({ stage: 'checks', status: 'failed' });
    expect(p.steps.at(0)?.durationMs).toEqual(expect.any(Number));
  });

  test('warnings need confirmWarnings when interactive', async () => {
    const p = ctxWith({ checks: [chk('w', false, 'warn')] });
    await checksStage(p, 'pre');
    await expect(checksStage(p, 'post')).rejects.toMatchObject({ code: 'warnings_unconfirmed', details: { warnings: [expect.objectContaining({ key: 'w' })] } });
    const confirmed = ctxWith({ checks: [chk('w', false, 'warn')], confirmWarnings: true });
    await checksStage(confirmed, 'pre');
    await expect(checksStage(confirmed, 'post')).resolves.toBeUndefined();
    expect(confirmed.warnings).toHaveLength(1);
    expect(confirmed.steps.map((s) => s.status)).toEqual(['warned', 'passed']); // one warning is one warned step, whichever pass found it
  });

  test('a warning is reported by the step of the pass that found it only: one warning is one warned step, two distinct warnings are two', async () => {
    const one = ctxWith({ checks: [chk('w', false, 'warn')], confirmWarnings: true });
    await checksStage(one, 'pre');
    await checksStage(one, 'post');
    expect(one.steps.filter((s) => s.status === 'warned')).toHaveLength(1);
    expect(one.warnings).toHaveLength(1);
    const calls = (key: string): NamedCheck => chk(key, { '==': [{ var: 'calls.x' }, 'never'] }, 'warn');
    const two = ctxWith({ checks: [chk('w1', false, 'warn'), calls('w2')], confirmWarnings: true });
    await checksStage(two, 'pre');
    await checksStage(two, 'post');
    expect(two.steps.filter((s) => s.status === 'warned').map((s) => s.message)).toEqual(['w1: w1 failed', 'w2: w2 failed']);
    // unconfirmed: the pass that found nothing new says passed, the error still carries every warning for the dialog
    const unconfirmed = ctxWith({ checks: [chk('w', false, 'warn')] });
    await checksStage(unconfirmed, 'pre');
    await expect(checksStage(unconfirmed, 'post')).rejects.toMatchObject({ code: 'warnings_unconfirmed', details: { warnings: [expect.objectContaining({ key: 'w' })] } });
    expect(unconfirmed.steps.map((s) => s.status)).toEqual(['warned', 'passed']);
  });

  test('a non-interactive trigger treats warnings as confirmed', async () => {
    const p = ctxWith({ checks: [chk('w', false, 'warn')], interactive: false });
    await checksStage(p, 'pre');
    await expect(checksStage(p, 'post')).resolves.toBeUndefined();
  });

  test('blocking failures beat warnings', async () => {
    const p = ctxWith({ checks: [chk('w', false, 'warn'), chk('a', false)] });
    await expect(checksStage(p, 'pre')).rejects.toMatchObject({ code: 'checks_failed' });
  });

  test('rules see row, run, input, actor and calls', async () => {
    const p = ctxWith({
      checks: [
        chk('row', { '==': [{ var: 'row.amount' }, 10] }),
        chk('run', { '==': [{ var: 'run.context.amount' }, 5] }),
        chk('actor', { in: ['member', { var: 'actor.roles' }] }),
        chk('state', { '==': [{ var: 'run.state' }, 'review'] }),
      ],
    });
    await expect(checksStage(p, 'pre')).resolves.toBeUndefined();
    const q = ctxWith({ checks: [chk('credit', { '==': [{ var: 'calls.credit.ok' }, true] })], calls: { credit: { ok: true } } });
    await expect(checksStage(q, 'pre')).resolves.toBeUndefined(); // (nothing in pre: it waits for post)
    await expect(checksStage(q, 'post')).resolves.toBeUndefined();
    const r = ctxWith({ checks: [chk('credit', { '==': [{ var: 'calls.credit.ok' }, true] })], calls: { credit: { ok: false } } });
    await expect(checksStage(r, 'post')).rejects.toMatchObject({ code: 'checks_failed' });
  });

  test('checks reading calls.* wait for the post pass', () => {
    expect(splitChecks([chk('x', { '==': [{ var: 'calls.credit.ok' }, true] })]).post).toHaveLength(1);
    const s = splitChecks([chk('a', true), chk('b', { and: [OK, { '>=': [{ var: ['calls.credit.limit', 0] }, 1] }] }), fnChk('f1'), fnChk('f2', [{ name: 'c', kind: 'calls' }]), chk('d', { '==': [{ var: 'row.calls_total' }, 1] })]);
    expect(s.pre.map((c) => c.key)).toEqual(['a', 'f1', 'd']);
    expect(s.post.map((c) => c.key)).toEqual(['b', 'f2']);
    expect(ruleReadsCalls({ var: 'calls' })).toBe(true);
    expect(ruleReadsCalls({ var: 'callsign' })).toBe(false);
  });

  test('a function check: ok passes, ok:false uses its message and severity, a bad output blocks', async () => {
    const invoke = jest.fn();
    const p = ctxWith({ checks: [fnChk('f')], invoke });
    invoke.mockResolvedValueOnce({ ok: true, output: { ok: true }, durationMs: 1 });
    await expect(checksStage(p, 'pre')).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledWith(p.ctx, expect.anything(), expect.objectContaining({ context: 'check', runId: 'run1' }));

    invoke.mockResolvedValueOnce({ ok: true, output: { ok: false, message: 'Too big', severity: 'warn' }, durationMs: 1 });
    const w = ctxWith({ checks: [fnChk('f')], invoke, interactive: false });
    await checksStage(w, 'pre');
    expect(w.warnings).toEqual([{ key: 'f', message: 'Too big', severity: 'warn' }]);

    invoke.mockResolvedValueOnce({ ok: true, output: { nope: 1 }, durationMs: 1 });
    await expect(checksStage(ctxWith({ checks: [fnChk('f')], invoke }), 'pre')).rejects.toMatchObject({
      code: 'checks_failed',
      details: { failures: [{ key: 'f', severity: 'block', message: expect.stringContaining('Check "Fn f" could not run') }] },
    });
  });

  test('[security] [access] read_as: workflow for a caller who sees fewer columns: the function\'s message and error text are replaced by the check\'s own', async () => {
    const invoke = jest.fn();
    const hidden = (readAs: string, shownValues: Record<string, unknown>) => {
      const p = ctxWith({ checks: [fnChk('f')], invoke });
      (p.transition as { read_as: string }).read_as = readAs;
      (p as { row: unknown }).row = { values: shownValues };
      (p as { rowValues: unknown }).rowValues = { code: 'c1', secret: 'SECRET-77' };
      return p;
    };
    invoke.mockResolvedValue({ ok: true, output: { ok: false, message: 'secret is SECRET-77' }, durationMs: 1 });
    await expect(checksStage(hidden('workflow', { code: 'c1' }), 'pre')).rejects.toMatchObject({ details: { failures: [{ key: 'f', message: 'f failed' }] } });
    // the caller sees every column, or the function read as the actor: the function's own message stands
    await expect(checksStage(hidden('workflow', { code: 'c1', secret: 'SECRET-77' }), 'pre')).rejects.toMatchObject({ details: { failures: [{ message: 'secret is SECRET-77' }] } });
    await expect(checksStage(hidden('actor', { code: 'c1' }), 'pre')).rejects.toMatchObject({ details: { failures: [{ message: 'secret is SECRET-77' }] } });
    // a transition fired by an effect (parent commit rethrows its failure to the parent's caller): no view of the row to compare, so the check's own message
    const fired = hidden('workflow', { code: 'c1', secret: 'SECRET-77' });
    (fired as { trigger: string }).trigger = 'effect';
    (fired as { row: unknown }).row = null;
    invoke.mockResolvedValue({ ok: true, output: { ok: false, message: 'secret is SECRET-77' }, durationMs: 1 });
    await expect(checksStage(fired, 'pre')).rejects.toMatchObject({ details: { failures: [{ message: 'f failed' }] } });
    // an error text is no escape either
    invoke.mockResolvedValue({ ok: false, error: { code: 'function_error', message: 'bad SECRET-77' }, durationMs: 1 });
    await expect(checksStage(hidden('workflow', { code: 'c1' }), 'pre')).rejects.toMatchObject({ details: { failures: [{ message: 'Check "Fn f" could not run: the function failed' }] } });
    invoke.mockRejectedValue(new PlatformError('binding_limit', 'saw SECRET-77'));
    await expect(checksStage(hidden('workflow', { code: 'c1' }), 'pre')).rejects.toMatchObject({ details: { failures: [{ message: 'Check "Fn f" could not run: a bound column is not available' }] } });
  });

  test('a function error or a binding error is a blocking failure "could not run"', async () => {
    const invoke = jest.fn();
    invoke.mockResolvedValueOnce({ ok: false, error: { code: 'function_error', message: 'boom' }, durationMs: 1 });
    await expect(checksStage(ctxWith({ checks: [fnChk('f')], invoke }), 'pre')).rejects.toMatchObject({
      details: { failures: [{ key: 'f', message: 'Check "Fn f" could not run: boom', severity: 'block' }] },
    });
    invoke.mockRejectedValueOnce(new PlatformError('binding_limit', 'too many bindings'));
    await expect(checksStage(ctxWith({ checks: [fnChk('f')], invoke }), 'pre')).rejects.toMatchObject({
      details: { failures: [{ message: 'Check "Fn f" could not run: too many bindings' }] },
    });
    invoke.mockRejectedValueOnce(new Error('db down'));
    await expect(checksStage(ctxWith({ checks: [fnChk('f')], invoke }), 'pre')).rejects.toThrow('db down');
  });

  test('a rule the evaluator cannot run is a blocking failure, not a crash', async () => {
    const p = ctxWith({ checks: [chk('bad', { nonsense: [1] })] });
    await expect(checksStage(p, 'pre')).rejects.toMatchObject({ code: 'checks_failed', details: { failures: [{ key: 'bad', message: expect.stringContaining('could not run') }] } });
  });

  test('a hidden_column binding error does not name the column (N3)', async () => {
    const invoke = jest.fn().mockRejectedValueOnce(new PlatformError('hidden_column', 'Hidden column: salary', { column: 'salary' }));
    const err = (await checksStage(ctxWith({ checks: [fnChk('f')], invoke }), 'pre').catch((e: unknown) => e)) as PlatformError;
    expect(JSON.stringify(err.details)).not.toContain('salary');
    expect(err.message).not.toContain('salary');
  });

  test('a function check message is capped at 500 characters (N7); dryRun invokes without an audit row (N2)', async () => {
    const invoke = jest.fn().mockResolvedValue({ ok: true, output: { ok: false, message: 'x'.repeat(2000) }, durationMs: 1 });
    const p = ctxWith({ checks: [fnChk('f')], invoke });
    (p.request as { dryRun?: boolean }).dryRun = true;
    const err = (await checksStage(p, 'pre').catch((e: unknown) => e)) as PlatformError;
    expect((err.details as { failures: CheckFailure[] }).failures[0].message).toHaveLength(500);
    expect(invoke.mock.calls[0][2]).toMatchObject({ audit: false });
    await checksStage(ctxWith({ checks: [fnChk('f')], invoke }), 'pre').catch(() => undefined);
    expect(invoke.mock.calls[1][2]).not.toHaveProperty('audit');
  });
});

// Track R Task 55: rule calls in checks.
const MATCHES = {
  kind: 'expression',
  inputs: { year: { type: 'number', required: true }, plan: { type: 'text', required: true } },
  params: {},
  body: { and: [{ '==': [{ var: 'plan' }, 'PLAN-21'] }, { '<=': [{ var: 'year' }, 2021] }] },
  output: { type: 'boolean' },
  tests: [],
};
const envWith = (trace = false): EngineRuleEnv => ({
  asOf: '2026-10-03',
  ...(trace ? { traces: [] } : {}),
  rules: {
    resolve: (key) => (key === 'plan_matches_asset' ? ({ key, versionNo: 1, definition: MATCHES } as never) : null),
    exists: (key) => key === 'plan_matches_asset',
  },
});
const matches = (year: number) => ({ rule: ['plan_matches_asset', { year, plan: 'PLAN-21' }] });

describe('[rules] named checks call rules', () => {
  test('[rules] a rule check blocks a 2023 asset against PLAN-21, names the failing check and leaves a trace', async () => {
    const env = envWith(true);
    const p = ctxWith({ checks: [chk('plan', matches(2023)), chk('ok', true)], ruleEnv: env });
    await expect(checksStage(p, 'pre')).rejects.toMatchObject({
      code: 'checks_failed',
      details: { failures: [{ key: 'plan', message: 'plan failed', severity: 'block' }] },
    });
    expect(env.traces).toHaveLength(1);
    expect(env.traces![0]).toMatchObject({ rule: { key: 'plan_matches_asset' }, value: false });
  });

  test('[rules] a 2020 asset passes the same check', async () => {
    await expect(checksStage(ctxWith({ checks: [chk('plan', matches(2020))], ruleEnv: envWith() }), 'pre')).resolves.toBeUndefined();
  });

  test('a function that throws a non-PlatformError is rethrown as is (the HTTP layer renders it as a generic 500 without its message), under staticMessage too', async () => {
    const boom = new Error('the secret is S1');
    await expect(evaluateCheck(fnChk('f'), { run: {}, row: null } as never, { invoke: async () => { throw boom; } }, undefined, { staticMessage: true })).rejects.toBe(boom);
  });
  test('[rules] a missing rule fails the check closed with the evaluator message', async () => {
    const f = await evaluateCheck(chk('gone', { rule: ['no_such_rule', {}] }), { run: {}, row: null } as never, { invoke: jest.fn() }, envWith());
    expect(f).toMatchObject({ key: 'gone', severity: 'block', message: expect.stringContaining('could not run') });
    // a warn check that cannot run still blocks
    const w = await evaluateCheck(chk('gone', { rule: ['no_such_rule', {}] }, 'warn'), {} as never, { invoke: jest.fn() }, envWith());
    expect(w?.severity).toBe('block');
  });

  test('[rules] the could-not-run message carries the error code, never the evaluator message or input values', async () => {
    const f = await evaluateCheck(chk('gone', { rule: ['no_such_rule', { amount: 'secret-value' }] }), { run: {}, row: null } as never, { invoke: jest.fn() }, envWith());
    expect(f?.message).toContain('could not run');
    expect(f?.message).toContain('unknown_rule');
    expect(f?.message).not.toContain('secret-value');
  });

  test('[rules] a rule call without any rule source fails closed (never passes)', async () => {
    const f = await evaluateCheck(chk('x', matches(2020)), {} as never, { invoke: jest.fn() });
    expect(f).not.toBeNull();
  });

  test('[rules] the automatic pre-filter refuses a candidate whose rule check fails and keeps one that passes', () => {
    expect(ruleCheckBlocks([chk('s', matches(2023))], {} as never, envWith())).toBe(true);
    expect(ruleCheckBlocks([chk('s', matches(2020))], {} as never, envWith())).toBe(false);
    expect(ruleCheckBlocks([chk('s', { rule: ['no_such_rule', {}] })], {} as never, envWith())).toBe(true);
  });

  test('[rules] an expression without new operators takes the old evaluator, unchanged', async () => {
    expect(await evaluateCheck(chk('a', true), {} as never, { invoke: jest.fn() })).toBeNull();
    expect(await evaluateCheck(chk('a', false), {} as never, { invoke: jest.fn() })).toEqual({ key: 'a', message: 'a failed', severity: 'block' });
  });
});

describe('[engine] check root', () => {
  test('checkRoot reads the transaction instant the context carries (a fired child inside its parent\'s transaction)', () => {
    const run = { id: 'r1', current_state_id: null, run_no: 1, status: 'running', context: {}, depth: 0, correlation_key: null, started_by: null, parent_run_id: null };
    const p = { ctx: { actor: { kind: 'workflow', userId: null, roles: [], attributes: {} } }, run, rowValues: null, input: {}, calls: {}, fromStateKey: 'a', version: { workflow: { key: 'wf' } }, now: '2026-10-05T01:02:03.004Z' };
    expect(checkRoot(p as never).now).toBe('2026-10-05T01:02:03.004Z');
  });

  test('checkRoot exposes run.startedByRoles from the run row (the starter\'s roles at start), not the acting system actor\'s roles', () => {
    const run = { id: 'r1', current_state_id: null, run_no: 1, status: 'running', context: {}, depth: 0, correlation_key: null, started_by: 'u1', started_by_roles: ['approver'], parent_run_id: null };
    const p = { ctx: { actor: { kind: 'system', userId: null, roles: [], attributes: {} } }, run, rowValues: null, input: {}, calls: {}, fromStateKey: 'a', version: { workflow: { key: 'wf' } } };
    const root = checkRoot(p as never);
    expect(root.run.startedByRoles).toEqual(['approver']);
    expect(root.actor.roles).toEqual([]);
  });
});

describe('[engine] transition check function env', () => {
  test('read_as workflow transitions read their Functions\' own bindings as the workflow (readAsOwnBindings); read_as actor never does', () => {
    const run = { id: 'r1', current_state_id: null, run_no: 1, status: 'running', context: {}, depth: 0, correlation_key: null, started_by: null, parent_run_id: null };
    for (const read_as of ['actor', 'workflow']) {
      const p = { ctx: { actor: { kind: 'user', userId: 'u1', roles: [], attributes: {} } }, run, table: { table: { id: 't1' } }, transition: { read_as }, rowValues: null, input: {}, calls: {}, fromStateKey: 'a', version: { workflow: { key: 'wf' } } };
      const env = functionEnv(p as never, undefined, true);
      const transformEnv = functionEnv(p as never); // transforms write what they read: never lifted
      expect(transformEnv.readAsOwnBindings).toBeUndefined();
      expect(env.readAsOwnBindings).toBe(read_as === 'workflow' ? true : undefined);
      expect(env.readAs).toBe(read_as);
    }
  });
});

describe('[security] [access] a function check reading another table keeps its static message (ACCESS-LOCK-HIDDEN-FUNCTION-CHECK-OTHER-TABLE-MESSAGE)', () => {
  const quote = (): jest.Mock => jest.fn(async () => ({ ok: true, output: { ok: false, message: 'balance 9999 of ACME' } }));
  const fail = async (o: { readAs?: string; unmanaged?: jest.Mock }): Promise<string> => {
    const p = ctxWith({ checks: [fnChk('fc')], invoke: quote(), ...o });
    try {
      await checksStage(p, 'pre');
    } catch (e) {
      return (e as PlatformError).message;
    }
    return 'passed';
  };

  test('a read_as: workflow check binding a table the caller does not manage answers with the check message, not the function\'s', async () => {
    expect(await fail({ readAs: 'workflow', unmanaged: jest.fn(async () => true) })).toBe('fc failed');
  });
  test('a manager of the other table (or no other table) keeps the function message', async () => {
    expect(await fail({ readAs: 'workflow', unmanaged: jest.fn(async () => false) })).toBe('balance 9999 of ACME');
    expect(await fail({ readAs: 'workflow' })).toBe('balance 9999 of ACME');
  });
  test('an actor-read transition never lifts the other table, so it is not asked', async () => {
    const unmanaged = jest.fn(async () => true);
    expect(await fail({ readAs: 'actor', unmanaged })).toBe('balance 9999 of ACME');
    expect(unmanaged).not.toHaveBeenCalled();
  });
});
