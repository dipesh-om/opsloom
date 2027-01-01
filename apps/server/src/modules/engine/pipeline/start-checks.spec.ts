import type { FunctionRef, NamedCheck, RunFunctionResult } from '@wb/types';
import type { Actor, TenantContext } from '../../../common/request-context';
import { evaluateStartChecks, startCheckProblems, startCheckSteps, type StartCheckDeps } from './start-checks';

const actor: Actor = { kind: 'user', userId: 'u1', roles: ['buyer'], attributes: {} };
const ctx: TenantContext = { workspaceId: 'ws', requestId: 'r', actor };
const rule = (key: string, r: object | boolean, severity: 'block' | 'warn' = 'block'): NamedCheck => ({ key, label: key, rule: r as NamedCheck['rule'], message: `${key} failed`, severity });
const fn = (key: string): NamedCheck => ({ key, label: key, function: { functionId: key, versionId: 'v', bindings: [] }, message: `${key} failed`, severity: 'block' });
const tx = {} as never;

function deps(invoke: (ref: FunctionRef, opts: Record<string, unknown>) => Promise<RunFunctionResult> = async () => ({ ok: true, output: { ok: true } }) as RunFunctionResult): StartCheckDeps & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    functions: { invoke: async (_c, ref, opts) => { calls.push(opts as never); return invoke(ref, opts as never); } },
    workflowKey: 'wf',
    run: { id: 'run1', state: 'start', depth: 0, startedBy: 'u1', startedByRoles: ['approver'], parentRunId: null },
  };
}

describe('[workflows] evaluateStartChecks', () => {
  const root = { row: { amount: 50 }, input: { n: 2 }, actor };
  test('rules see {row, run, input, actor}; blocking failures and warnings are returned in check order', async () => {
    const checks = [
      rule('amount', { '<': [{ var: 'row.amount' }, 10] }),
      rule('input', { '>': [{ var: 'input.n' }, 0] }),
      rule('soft', { '<': [{ var: 'row.amount' }, 20] }, 'warn'),
      rule('who', { in: ['buyer', { var: 'actor.roles' }] }),
      rule('run', { '==': [{ var: 'run.state' }, 'start'] }),
      rule('wf', { '==': [{ var: 'run.workflowKey' }, 'nope'] }),
    ];
    const r = await evaluateStartChecks(ctx, checks, root, deps());
    expect(r.failures.map((f) => f.key)).toEqual(['amount', 'wf']);
    expect(r.warnings.map((f) => f.key)).toEqual(['soft']);
  });
  test('a start rule reads run.startedByRoles (the starter\'s roles)', async () => {
    const rule = (role: string): NamedCheck => ({ key: 'r', label: 'r', rule: { in: [role, { var: 'run.startedByRoles' }] }, message: 'no', severity: 'block' }) as NamedCheck;
    expect((await evaluateStartChecks(ctx, [rule('approver')], root, deps())).failures).toEqual([]);
    expect((await evaluateStartChecks(ctx, [rule('clerk')], root, deps())).failures).toHaveLength(1);
  });

  test('no checks: nothing to do', async () => {
    expect(await evaluateStartChecks(ctx, [], root, deps())).toEqual({ failures: [], warnings: [] });
    expect(startCheckSteps([], [], 0)).toEqual([]);
  });
  test('a function check runs with no run id (no run exists yet) and its {ok:false} fails; a check that cannot run blocks', async () => {
    const d = deps(async (ref) => (ref.functionId === 'bad' ? ({ ok: false, error: { message: 'boom' } } as RunFunctionResult) : ({ ok: true, output: { ok: false, message: 'no way', severity: 'warn' } } as RunFunctionResult)));
    const r = await evaluateStartChecks(ctx, [fn('soft'), fn('bad')], root, d);
    expect(r.warnings).toEqual([expect.objectContaining({ key: 'soft', message: 'no way' })]);
    expect(r.failures).toEqual([expect.objectContaining({ key: 'bad', severity: 'block' })]);
    expect(d.calls.every((c) => c.runId === undefined && c.context === 'check')).toBe(true);
  });
  test('a function check reads its own bound tables as the workflow (readAsOwnBindings), nothing broader is requested', async () => {
    const d = deps();
    await evaluateStartChecks(ctx, [fn('soft')], root, d);
    const env = (d.calls[0] as { env: Record<string, unknown> }).env;
    expect(env).toMatchObject({ readAs: 'workflow', readAsOwnBindings: true });
    expect(env.readAsTables).toBeUndefined();
  });
  test('[security] [access] a starter who sees fewer cells than the row gets the check\'s own message, never the function\'s (staticMessage)', async () => {
    const leak = async () => ({ ok: true, output: { ok: false, message: 'the secret is S1' } }) as RunFunctionResult;
    const shown = await evaluateStartChecks(ctx, [fn('c')], root, { ...deps(leak), staticMessage: true });
    expect(shown.failures).toEqual([expect.objectContaining({ key: 'c', message: 'c failed' })]);
    expect(JSON.stringify(shown)).not.toContain('S1');
    const full = await evaluateStartChecks(ctx, [fn('c')], root, deps(leak));
    expect(full.failures[0]!.message).toBe('the secret is S1');
  });
  test('rowRef is handed to function checks only when the row pre-exists', async () => {
    const d = deps();
    await evaluateStartChecks(ctx, [fn('f')], root, { ...d, rowRef: { tableId: 't', rowId: 'r' } });
    expect(d.calls[0].rowRef).toEqual({ tableId: 't', rowId: 'r' });
    const d2 = deps();
    await evaluateStartChecks(ctx, [fn('f')], root, d2);
    expect(d2.calls[0].rowRef).toBeUndefined();
  });
  test('a row created by this transaction reaches function checks as env.pendingRow (no rowRef: the check runs on its own connection)', async () => {
    const d = deps();
    const pendingRow = { id: 'r', displayId: 'R-1', version: 1, values: { status: 'new' } };
    await evaluateStartChecks(ctx, [fn('f')], root, { ...d, pendingRow });
    expect(d.calls[0].rowRef).toBeUndefined();
    expect((d.calls[0].env as { pendingRow?: unknown; row?: unknown }).pendingRow).toEqual(pendingRow);
    expect((d.calls[0].env as { row?: unknown }).row).toBeUndefined();
  });

  test('a check that reads calls.* fails closed: a blocking "could not run" failure, never evaluated (rule or function)', async () => {
    const fnCalls = { key: 'fc', label: 'fc', function: { functionId: 'f', versionId: null, bindings: [{ name: 'x', kind: 'calls' }] }, message: 'm', severity: 'warn' } as unknown as NamedCheck;
    const d = deps();
    const r = await evaluateStartChecks(ctx, [rule('ok', true), rule('c', { '==': [{ var: 'calls.a' }, null] }, 'warn'), fnCalls], root, d);
    expect(r.failures.map((f) => [f.key, f.severity])).toEqual([['c', 'block'], ['fc', 'block']]);
    expect(r.failures[0].message).toContain('could not run: a start has no pre-calls');
    expect(d.calls).toHaveLength(0);
  });
  test('steps: passed, or warned with the warnings', () => {
    expect(startCheckSteps([rule('a', true)], [], 3)).toEqual([{ stage: 'checks', status: 'passed', durationMs: 3 }]);
    expect(startCheckSteps([rule('a', true)], [{ key: 'w', message: 'm', severity: 'warn' }], 3)[0]).toMatchObject({ status: 'warned', message: 'w: m' });
  });
});

describe('[workflows] startCheckProblems', () => {
  test('check_shape, unknown_logic_op, start_check_calls, duplicate keys', () => {
    const both = { ...rule('b', true), function: { functionId: 'f', versionId: null, bindings: [] } } as NamedCheck;
    const none = { key: 'n', label: 'n', message: 'm', severity: 'block' } as NamedCheck;
    const p = startCheckProblems([both, none, rule('o', { nope: [1] }), rule('c', { '==': [{ var: 'calls.a' }, 1] }), rule('c', true)], 'startChecks');
    expect(p.map((x) => `${x.code}@${x.path}`)).toEqual(['check_shape@startChecks.b', 'check_shape@startChecks.n', 'unknown_logic_op@startChecks.o', 'start_check_calls@startChecks.c', 'check_shape@startChecks.c']);
    const fnCalls = { key: 'f', label: 'f', function: { functionId: 'f', versionId: null, bindings: [{ kind: 'calls', key: 'x' }] }, message: 'm', severity: 'block' } as unknown as NamedCheck;
    expect(startCheckProblems([fnCalls], 'binding.startChecks').map((x) => x.code)).toEqual(['start_check_calls']);
    expect(startCheckProblems([rule('ok', { '>': [{ var: 'input.n' }, 0] })], 'startChecks')).toEqual([]);
  });
});
