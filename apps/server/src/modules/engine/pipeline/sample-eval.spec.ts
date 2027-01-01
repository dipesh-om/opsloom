import type { GraphSnapshot } from '../graph.repo';
import type { TransitionRow } from './run-move';
import { evaluateSample, NO_SERVICES, type SampleEvalInput } from './sample-eval';

const version = { version: { runVariablesSchema: null }, workflow: { id: 'wf', key: 'wf' }, transitions: [{ key: 'go', fromStateKey: 'a', toStateKey: 'b' }] } as unknown as GraphSnapshot;
const transition = (over: Record<string, unknown> = {}): TransitionRow =>
  ({ key: 'go', allowed_roles: ['ops'], condition: null, checks: [], transforms: [], pre_calls: [], form_version_id: null, input_schema: null, ...over }) as unknown as TransitionRow;
const run = (t: TransitionRow, over: Partial<SampleEvalInput> = {}) =>
  evaluateSample({ workspaceId: 'ws', version, transition: t, rowSnapshot: { amount: 5 }, input: {}, actor: { roles: ['ops'], attributes: {} }, recordedCalls: {}, ...over });
const stage = (e: Awaited<ReturnType<typeof run>>, s: string) => e.stages.find((x) => x.stage === s)!;

describe('[engine] evaluateSample', () => {
  test('commit, post actions and timers are always skipped; a bare transition commits', async () => {
    const e = await run(transition());
    expect(e.committed).toBe(true);
    for (const s of ['commit', 'post_actions', 'timers']) expect(stage(e, s).actual).toBe('skipped');
    expect(stage(e, 'access').actual).toBe('passed');
  });

  test('a function check is skipped by key, never invoked (the services are stubs that throw)', async () => {
    const e = await run(transition({ checks: [{ key: 'fn_check', phase: 'pre', functionId: 'f', versionId: 'v' }] }));
    expect(stage(e, 'checks')).toMatchObject({ actual: 'skipped', keys: ['skipped:fn_check'] });
    expect(e.committed).toBe(true);
  });

  test('a pinned form is skipped; a pre-call is replayed from its recording or skipped, never called', async () => {
    const pre = [{ key: 'lookup' }, { key: 'other' }];
    const e = await run(transition({ form_version_id: 'fv', pre_calls: pre }), { recordedCalls: { lookup: { ok: true } } });
    expect(stage(e, 'input')).toMatchObject({ actual: 'skipped', keys: ['skipped:form'] });
    expect(stage(e, 'pre_calls').keys).toEqual(['lookup', 'skipped:other']);
    expect(stage(e, 'pre_calls').actual).toBe('passed');
  });

  test('stage 1 uses the saved actor roles only; an owner role passes, a missing role fails with a code', async () => {
    const t = transition();
    expect(stage(await run(t, { actor: { roles: ['ops'], attributes: {} } }), 'access').actual).toBe('passed');
    const denied = await run(t, { actor: { roles: ['other'], attributes: {} } });
    expect(stage(denied, 'access')).toMatchObject({ actual: 'failed', keys: ['transition_role'] });
    expect(denied.committed).toBe(false);
    expect(stage(denied, 'checks').actual).toBe('skipped'); // a stage after a failure never runs
    expect(stage(await run(t, { actor: { roles: ['owner'], attributes: {} } }), 'access').actual).toBe('passed');
  });

  test('a hub scope binds the owner too: a row of another hub fails with transition_hub_scope', async () => {
    const t = transition({ hub_scope: { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] } });
    const owner = (hub: string) => run(t, { actor: { roles: ['owner'], attributes: { hub } }, rowSnapshot: { hub: 'north' } });
    expect(stage(await owner('north'), 'access').actual).toBe('passed');
    expect(stage(await owner('south'), 'access')).toMatchObject({ actual: 'failed', keys: ['transition_hub_scope'] });
  });

  test('assignee and four-eyes are listed as skipped, never silently passed (the owner too)', async () => {
    const e = await run(transition({ require_assignee: true, four_eyes: { notActorOf: 'draft' } }));
    expect(stage(e, 'access')).toMatchObject({ actual: 'passed', keys: ['skipped:four_eyes', 'skipped:require_assignee'] });
    const owner = await run(transition({ require_assignee: true }), { actor: { roles: ['owner'], attributes: {} } });
    expect(stage(owner, 'access').keys).toEqual(['skipped:require_assignee']);
    expect(stage(await run(transition()), 'access').keys).toEqual([]);
  });

  test('a condition on a derived list (actor.reports / actor.team) is skipped, not failed with derived_list_unresolved', async () => {
    const reports = await run(transition({ condition: { in: [{ var: 'row.owner' }, { var: 'actor.reports.direct' }] } }));
    expect(stage(reports, 'access')).toMatchObject({ actual: 'passed', keys: ['skipped:derived_list'] });
    expect(reports.committed).toBe(true);
    const team = await run(transition({ condition: { in: [{ var: 'row.owner' }, { var: 'actor.team.mine' }] } }));
    expect(stage(team, 'access').keys).toEqual(['skipped:derived_list']);
    // a plain condition is still evaluated
    const plain = await run(transition({ condition: { '>': [{ var: 'row.amount' }, 100] } }));
    expect(stage(plain, 'access')).toMatchObject({ actual: 'failed', keys: ['transition_condition'] });
  });

  test('a recording is replayed as is: the pre-call pass rule (over the raw body, which a sample does not keep) is not re-judged', async () => {
    const t = transition({
      pre_calls: [{ key: 'lookup', pass: { '==': [{ var: 'body.ok' }, true] } }],
      checks: [{ key: 'credit_ok', label: 'c', rule: { '==': [{ var: 'calls.lookup.ok' }, true] }, message: 'm', severity: 'block' }],
    });
    // a recorded answer the pass rule would have refused live still replays; the verdict is the check on calls.*
    const bad = await run(t, { recordedCalls: { lookup: { ok: false } } });
    expect(stage(bad, 'pre_calls')).toMatchObject({ actual: 'passed', keys: ['lookup'] });
    expect(stage(bad, 'checks')).toMatchObject({ actual: 'failed', keys: ['credit_ok'] });
    expect(bad.committed).toBe(false);
    const good = await run(t, { recordedCalls: { lookup: { ok: true } } });
    expect(stage(good, 'checks').actual).toBe('passed');
  });

  test('a post-pass check on calls.* is skipped, not judged on an empty answer, when a recording is missing', async () => {
    const t = transition({
      pre_calls: [{ key: 'lookup' }],
      checks: [{ key: 'credit_ok', label: 'c', rule: { '==': [{ var: 'calls.lookup.ok' }, true] }, message: 'm', severity: 'block' }],
    });
    const missing = await run(t);
    expect(stage(missing, 'checks')).toMatchObject({ actual: 'skipped', keys: ['skipped:credit_ok'] });
    expect(missing.committed).toBe(true);
    const good = await run(t, { recordedCalls: { lookup: { ok: true } } });
    expect(stage(good, 'checks').actual).toBe('passed');
    const bad = await run(t, { recordedCalls: { lookup: { ok: false } } });
    expect(stage(bad, 'checks')).toMatchObject({ actual: 'failed', keys: ['credit_ok'] });
  });

  test('with a recording missing the non-calls rule checks are still evaluated; only the calls-reading ones are skipped', async () => {
    const mk = (amount: number) => ({ rowSnapshot: { amount } });
    const t = transition({
      pre_calls: [{ key: 'lookup' }],
      checks: [
        { key: 'amount_ok', label: 'a', rule: { '>': [{ var: 'row.amount' }, 10] }, message: 'm', severity: 'block' },
        { key: 'credit_ok', label: 'c', rule: { '==': [{ var: 'calls.lookup.ok' }, true] }, message: 'm', severity: 'block' },
      ],
    });
    const fine = await run(t, mk(50));
    expect(stage(fine, 'checks')).toMatchObject({ actual: 'passed', keys: ['skipped:credit_ok'] });
    expect(fine.committed).toBe(true);
    const low = await run(t, mk(1));
    expect(stage(low, 'checks')).toMatchObject({ actual: 'failed', keys: ['amount_ok'] });
    expect(low.committed).toBe(false);
  });

  test('an optional actor id feeds stage 1 and the rules\' actor root as data (row.created_by == actor.id)', async () => {
    const t = transition({ condition: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
    const mine = await run(t, { rowSnapshot: { created_by: 'u-1' }, actor: { id: 'u-1', roles: ['ops'], attributes: {} } });
    expect(stage(mine, 'access').actual).toBe('passed');
    const other = await run(t, { rowSnapshot: { created_by: 'u-1' }, actor: { id: 'u-2', roles: ['ops'], attributes: {} } });
    expect(stage(other, 'access')).toMatchObject({ actual: 'failed', keys: ['transition_condition'] });
    const none = await run(t, { rowSnapshot: { created_by: 'u-1' } });
    expect(stage(none, 'access').actual).toBe('failed'); // no id saved: actor.id is null
  });

  test('the result carries no snapshot value', async () => {
    const e = await run(transition(), { rowSnapshot: { amount: 'SECRET-VAL' } });
    expect(JSON.stringify(e)).not.toContain('SECRET-VAL');
  });

  test('[review 23] a check that cannot be evaluated is an evaluation error; a check that answers false is not', async () => {
    const broken = await run(transition({ checks: [{ key: 'ghost', label: 'g', rule: { rule: ['no_such_rule', {}] }, message: 'm', severity: 'block' }] }));
    expect(broken.committed).toBe(false);
    expect(broken.errors).toEqual([{ stage: 'checks', code: 'check_error' }]);
    const refused = await run(transition({ checks: [{ key: 'low', label: 'l', rule: { '>': [{ var: 'row.amount' }, 100] }, message: 'm', severity: 'block' }] }));
    expect(stage(refused, 'checks').actual).toBe('failed');
    expect(refused.errors).toEqual([]);
    // a stage that fails for a reason of the person (no role) is not an evaluation error either
    expect((await run(transition(), { actor: { roles: ['other'], attributes: {} } })).errors).toEqual([]);
  });

  test('[review 23] every service of a sample throws: a replay can call out through none of them', () => {
    const s = NO_SERVICES as unknown as Record<string, Record<string, () => unknown>>;
    for (const [svc, fn] of [['forms', 'validateSubmission'], ['functions', 'invoke'], ['access', 'transitionAccess'], ['integrations', 'execute'], ['callLedger', 'operation'], ['callLedger', 'findReusable']] as const) {
      expect({ svc, fn, throws: (() => { try { s[svc]![fn]!(); return false; } catch { return true; } })() }).toEqual({ svc, fn, throws: true });
    }
  });
});
