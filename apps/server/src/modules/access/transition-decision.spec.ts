// AVAILBATCH: the one rule behind "may this reader fire this transition on this run", as a pure function over facts. The same function
// answers `transitionAccess` (fire path, available-transitions) and the batched check behind My tasks and Recent runs.
import type { Actor } from '../../common/request-context';
import { actorRules, decideTransition, roleRefusal, type DecisionInput, type Facts, type Step } from './transition-decision';

const user = (roles: string[], over: Partial<Actor> = {}): Actor => ({ kind: 'user', userId: 'u1', roles, attributes: {}, ...over });
const bound = { id: 'run1', workflowId: 'wf', statusColumnId: 'sc', tableId: 'tb', rowId: 'rw', startedBy: null };
const standalone = { ...bound, tableId: null, rowId: null };
const tr = (over: Record<string, unknown> = {}) => ({ key: 'approve', allowedRoles: ['approver'], condition: null, hubScope: null, requireAssignee: false, fourEyes: null, ...over }) as never;
const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({ actor: user(['approver']), admin: false, run: bound, transition: tr(), row: { name: 'x' }, ...over });
const rowOk = { viewable: true, editable: true, createdBy: 'creator' };

/** Drives `decideTransition` the way a loader does: answers each `need` from `supply`, records the order they were asked in. */
function drive(i: DecisionInput, supply: Facts): { done: Step; asked: string[] } {
  const facts: Facts = {};
  const asked: string[] = [];
  for (let n = 0; n < 10; n++) {
    const step = decideTransition(i, facts);
    if ('done' in step) return { done: step, asked };
    asked.push(step.need);
    const k = { row: 'row', actor: 'actor', assigned: 'assigned', fourEyes: 'lastFourEyes', hubEdit: 'hubEdit' }[step.need] as keyof Facts;
    // a non-owner always asks for the actor (a null condition still goes through the derived-list load): default to the reader
    const given = k in supply ? supply[k] : k === 'actor' ? i.actor : undefined;
    if (given === undefined) throw new Error(`no fact supplied for ${step.need}`);
    (facts as Record<string, unknown>)[k] = given;
  }
  throw new Error('did not settle');
}
const refusal = (r: { done: Step }) => ('done' in r.done && !r.done.done.ok ? r.done.done.code : 'ok');

describe('[engine] decideTransition', () => {
  test('a non-user actor passes every check without asking for any fact', () => {
    const r = drive(input({ actor: { kind: 'workflow', userId: null, roles: [], attributes: {} }, transition: tr({ requireAssignee: true, fourEyes: { notActorOf: 'a' }, hubScope: { '==': [1, 1] } }) }), {});
    expect(r.done).toEqual({ done: { ok: true } });
    expect(r.asked).toEqual([]);
  });

  test('a run naming only one of table and row is not_found, with no fact read', () => {
    for (const run of [{ ...bound, rowId: null }, { ...bound, tableId: null }]) {
      const r = drive(input({ run }), {});
      expect(refusal(r)).toBe('not_found');
      expect(r.asked).toEqual([]);
    }
  });

  test('not viewable is not_found, viewable but not editable is row_scope (the row check comes first, before roles)', () => {
    expect(refusal(drive(input({ actor: user([]) }), { row: { viewable: false, editable: false, createdBy: null } }))).toBe('not_found');
    expect(refusal(drive(input({ actor: user([]) }), { row: { viewable: true, editable: false, createdBy: null } }))).toBe('row_scope');
  });

  test('a standalone run skips the row check entirely', () => {
    const r = drive(input({ run: standalone }), {});
    expect(r.done).toEqual({ done: { ok: true } });
    expect(r.asked).toEqual(['actor']); // never 'row'
  });

  test('a role the transition does not allow is transition_role; the actor fact is not even asked for', () => {
    const r = drive(input({ actor: user(['viewer']), transition: tr({ condition: { '==': [1, 1] } }) }), { row: rowOk });
    expect(refusal(r)).toBe('transition_role');
    expect(r.asked).toEqual(['row']);
  });

  test('an empty allowed_roles matches nobody but the owner', () => {
    expect(refusal(drive(input({ transition: tr({ allowedRoles: [] }) }), { row: rowOk }))).toBe('transition_role');
    expect(refusal(drive(input({ actor: user(['owner']), transition: tr({ allowedRoles: [] }) }), { row: rowOk }))).toBe('ok');
  });

  test('roleRefusal is what the decision uses: null for the owner and for a held role, transition_role otherwise', () => {
    expect(roleRefusal(user(['owner']), tr({ allowedRoles: [] }))).toBeNull();
    expect(roleRefusal(user(['approver']), tr())).toBeNull();
    expect(roleRefusal(user(['viewer']), tr())).toMatchObject({ ok: false, code: 'transition_role' });
  });

  test('a false condition is transition_condition, a true one passes; the owner skips it', () => {
    const cond = { '==': [{ var: 'row.name' }, 'y'] };
    const facts: Facts = { row: rowOk, actor: user(['approver']) };
    expect(refusal(drive(input({ transition: tr({ condition: cond }) }), facts))).toBe('transition_condition');
    expect(refusal(drive(input({ transition: tr({ condition: cond }), row: { name: 'y' } }), facts))).toBe('ok');
    const owner = drive(input({ actor: user(['owner']), transition: tr({ condition: cond }) }), { row: rowOk });
    expect(refusal(owner)).toBe('ok');
    expect(owner.asked).toEqual(['row']);
  });

  test('the condition sees the stored creator, not a column called created_by', () => {
    const cond = { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] };
    const facts = (createdBy: string | null): Facts => ({ row: { viewable: true, editable: true, createdBy }, actor: user(['approver']) });
    const t = tr({ condition: cond });
    expect(refusal(drive(input({ transition: t, row: { created_by: 'u1' } }), facts('someone')))).toBe('transition_condition');
    expect(refusal(drive(input({ transition: t }), facts('u1')))).toBe('ok');
    expect(refusal(drive(input({ transition: t }), facts(null)))).toBe('transition_condition');
  });

  test('a malformed condition throws (the caller drops the run), it is not a refusal', () => {
    const t = tr({ condition: { '==': [{ rule: ['limit', {}] }, true] } });
    expect(() => drive(input({ transition: t }), { row: rowOk, actor: user(['approver']) })).toThrow();
  });

  describe('hub scope', () => {
    const hub = { '==': [{ var: 'row.name' }, { var: 'actor.attributes.name' }] };
    const t = tr({ hubScope: hub });
    const a = user(['approver'], { attributes: { name: 'x' } });
    test('a scope the reader does not meet is transition_hub_scope, for the owner and admin too', () => {
      for (const actor of [user(['owner'], { attributes: { name: 'z' } }), user(['approver'], { attributes: { name: 'z' } })]) {
        expect(refusal(drive(input({ actor, transition: t, admin: actor.roles[0] === 'owner' }), { row: rowOk, actor, hubEdit: false }))).toBe('transition_hub_scope');
      }
    });
    test('a met scope passes when the reader cannot edit the column it reads, and refuses when they can', () => {
      expect(refusal(drive(input({ actor: a, transition: t }), { row: rowOk, actor: a, hubEdit: false }))).toBe('ok');
      expect(refusal(drive(input({ actor: a, transition: t }), { row: rowOk, actor: a, hubEdit: true }))).toBe('transition_hub_scope');
    });
    test('owner and admin are not asked whether they can edit the scoped column', () => {
      const o = user(['owner'], { attributes: { name: 'x' } });
      const r = drive(input({ actor: o, transition: t }), { row: rowOk, actor: o });
      expect(refusal(r)).toBe('ok');
      expect(r.asked).toEqual(['row', 'actor']);
      expect(refusal(drive(input({ actor: a, admin: true, transition: t }), { row: rowOk, actor: a }))).toBe('ok');
    });
    test('a standalone run is not asked the edit question either', () => {
      const r = drive(input({ actor: a, run: standalone, transition: t }), { actor: a });
      expect(r.asked).toEqual(['actor']);
    });
    test('the actor fact is asked for the condition (non-owner) and the hub scope together', () => {
      expect(actorRules(input({ transition: tr({ condition: { '==': [1, 1] }, hubScope: hub }) }))).toEqual([{ '==': [1, 1] }, hub]);
      expect(actorRules(input({ actor: user(['owner']), transition: tr({ condition: { '==': [1, 1] } }) }))).toEqual([]);
    });
  });

  test('require_assignee: not assigned is not_assignee, assigned passes', () => {
    const t = tr({ requireAssignee: true });
    const f = { row: rowOk, actor: user(['approver']) };
    expect(refusal(drive(input({ transition: t }), { ...f, assigned: false }))).toBe('not_assignee');
    expect(refusal(drive(input({ transition: t }), { ...f, assigned: true }))).toBe('ok');
  });

  test('the owner is still held to require_assignee and four_eyes', () => {
    const o = user(['owner']);
    expect(refusal(drive(input({ actor: o, transition: tr({ requireAssignee: true }) }), { row: rowOk, assigned: false }))).toBe('not_assignee');
    expect(refusal(drive(input({ actor: o, transition: tr({ fourEyes: { notActorOf: 'draft' } }) }), { row: rowOk, lastFourEyes: { actorId: 'u1' } }))).toBe('four_eyes');
  });

  describe('four eyes', () => {
    const t = tr({ fourEyes: { notActorOf: 'draft' } });
    const f = { row: rowOk };
    test('no entry for the named step fails closed', () => {
      expect(refusal(drive(input({ transition: t }), { ...f, lastFourEyes: null }))).toBe('four_eyes');
    });
    test('the reader performed it themselves is four_eyes; someone else, or the system (null actor), passes', () => {
      expect(refusal(drive(input({ transition: t }), { ...f, lastFourEyes: { actorId: 'u1' } }))).toBe('four_eyes');
      expect(refusal(drive(input({ transition: t }), { ...f, lastFourEyes: { actorId: 'u2' } }))).toBe('ok');
      expect(refusal(drive(input({ transition: t }), { ...f, lastFourEyes: { actorId: null } }))).toBe('ok');
    });
  });

  test('the checks run in the spec order: row, role, condition, hub scope, assignee, four eyes (the first failure wins, later facts are not asked)', () => {
    const all = tr({ condition: { '==': [1, 1] }, hubScope: { '==': [1, 1] }, requireAssignee: true, fourEyes: { notActorOf: 'draft' } });
    const ok = drive(input({ transition: all }), { row: rowOk, actor: user(['approver']), hubEdit: false, assigned: true, lastFourEyes: { actorId: 'u2' } });
    expect(refusal(ok)).toBe('ok');
    expect(ok.asked).toEqual(['row', 'actor', 'hubEdit', 'assigned', 'fourEyes']);
    const noAssignee = drive(input({ transition: all }), { row: rowOk, actor: user(['approver']), hubEdit: false, assigned: false });
    expect(refusal(noAssignee)).toBe('not_assignee');
    expect(noAssignee.asked).toEqual(['row', 'actor', 'hubEdit', 'assigned']);
  });
});
