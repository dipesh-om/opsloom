import { accessStage, automaticConditionHolds } from './access.stage';
import type { PipelineContext, Trigger } from '../pipeline-context';

// #966: an automatic transition's `condition` picks between automatic steps out of one state. The user trigger goes through
// `transitionAccess` (unchanged); an automatic one has no person to check, but its condition is still evaluated, over the row
// and run, with the system as the actor. Which transitions a non-user trigger may fire is `mayFire`'s decision, not this stage's.

const ctxWith = (trigger: Trigger, condition: unknown, o: { row?: Record<string, unknown>; transitionAccess?: jest.Mock } = {}): PipelineContext =>
  ({
    ctx: { workspaceId: 'w', requestId: 'r', actor: { kind: trigger === 'user' ? 'user' : 'system', userId: trigger === 'user' ? 'u' : null, roles: [], attributes: {} } },
    run: { id: 'run1', workflow_id: 'wf', status_column_id: null, table_id: null, row_id: null, started_by: 'u', context: {} },
    transition: { key: 'read_card', allowed_roles: [], condition, hub_scope: null, require_assignee: false, four_eyes: null },
    rowValues: o.row ?? { kind: 'card' },
    trigger,
    steps: [],
    services: { access: { transitionAccess: o.transitionAccess ?? jest.fn(async () => ({ ok: true })) } },
  }) as unknown as PipelineContext;

const isCard = { '==': [{ var: 'row.kind' }, 'card'] };

describe('[engine] access stage: the condition of an automatic transition', () => {
  test('a false condition refuses the candidate (transition_condition), so the engine tries the next one', async () => {
    const p = ctxWith('automatic', { '==': [{ var: 'row.kind' }, 'cheque'] });
    await expect(accessStage(p)).rejects.toMatchObject({ code: 'transition_condition' });
    expect(p.steps).toEqual([expect.objectContaining({ stage: 'access', status: 'failed' })]);
  });

  test('a true condition passes the candidate', async () => {
    const p = ctxWith('automatic', isCard);
    await accessStage(p);
    expect(p.steps).toEqual([expect.objectContaining({ stage: 'access', status: 'passed' })]);
  });

  test('no condition (null) passes: an automatic transition without one is taken as before', async () => {
    const p = ctxWith('automatic', null);
    await accessStage(p);
    expect(p.steps).toEqual([expect.objectContaining({ stage: 'access', status: 'skipped' })]);
  });

  test('a condition over a missing value does not match (fail closed)', async () => {
    await expect(accessStage(ctxWith('automatic', isCard, { row: {} }))).rejects.toMatchObject({ code: 'transition_condition' });
  });

  test('a condition that cannot be evaluated for the system actor (a derived actor list) refuses the candidate, it does not throw out of the engine', async () => {
    await expect(accessStage(ctxWith('automatic', { in: [{ var: 'row.owner' }, { var: 'actor.team.reports_to' }] }))).rejects.toMatchObject({ code: 'transition_condition' });
  });

  test('a malformed condition (an operator json-logic does not know) refuses the candidate as transition_condition, not a plain Error that stops the other candidates', async () => {
    await expect(accessStage(ctxWith('automatic', { foo: [1] }))).rejects.toMatchObject({ code: 'transition_condition' });
  });

  describe('automaticConditionHolds (what the loop guard asks too)', () => {
    const run = { id: 'run1', workflow_id: 'wf', started_by: 'u', row_id: null };
    const actor = { kind: 'system', userId: null, roles: [], attributes: {} } as never;
    test.each([
      [null, true],
      [{ '==': [{ var: 'row.kind' }, 'card'] }, true],
      [{ '==': [{ var: 'row.kind' }, 'cheque'] }, false],
      [{ foo: [1] }, false],
      [{ in: [{ var: 'row.owner' }, { var: 'actor.team.reports_to' }] }, false],
    ])('%j → %s', (condition, want) => expect(automaticConditionHolds(condition, { kind: 'card' }, run as never, actor)).toBe(want));
  });

  test.each([
    'signal', 'timer', 'fallback', 'effect',
  ] as const)('the %s trigger is still skipped: its condition is not read here', async (trigger) => {
    const p = ctxWith(trigger, { '==': [{ var: 'row.kind' }, 'cheque'] });
    await accessStage(p);
    expect(p.steps).toEqual([expect.objectContaining({ stage: 'access', status: 'skipped' })]);
  });

  test('the user trigger still goes through transitionAccess, and an automatic one never does', async () => {
    const transitionAccess = jest.fn(async () => ({ ok: true }));
    await accessStage(ctxWith('user', isCard, { transitionAccess }));
    expect(transitionAccess).toHaveBeenCalledTimes(1);
    await accessStage(ctxWith('automatic', isCard, { transitionAccess }));
    expect(transitionAccess).toHaveBeenCalledTimes(1);
  });
});
