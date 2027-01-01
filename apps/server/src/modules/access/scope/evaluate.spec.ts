import type { JsonLogic } from '@wb/types';
import { evalScope, type ScopeRoot } from './evaluate';
import { resolveDerivedLists } from './derived';

describe('[access] canonical scope semantics', () => {
  const root = (row: Record<string, unknown>, actor: Partial<ScopeRoot['actor']> = {}): ScopeRoot => ({
    row: { id: 'r1', created_by: 'u1', assignees: [], _status: {}, ...row },
    actor: { id: 'u1', roles: ['member'], attributes: {}, ...actor },
  });

  test('created by me', () => expect(evalScope({ '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] }, root({}))).toBe(true));

  test('missing actor attribute never matches', () => {
    const myRegion = { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] };
    expect(evalScope(myRegion, root({ region: null }))).toBe(false);
    expect(evalScope(myRegion, root({}))).toBe(false); // neither side present: still no match
    expect(evalScope(myRegion, root({ region: 'south' }, { attributes: { region: 'south' } }))).toBe(true);
    expect(evalScope({ '!=': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] }, root({ region: null }))).toBe(true);
  });

  test('null never satisfies an ordering comparison', () => {
    expect(evalScope({ '<': [{ var: 'row.amount' }, 100] }, root({ amount: null }))).toBe(false);
    expect(evalScope({ '>=': [{ var: 'row.amount' }, null] }, root({ amount: 5 }))).toBe(false);
    // …and negating it matches (two-valued logic; the SQL uses `is not true` for the same result)
    expect(evalScope({ '!': { '<': [{ var: 'row.amount' }, 100] } }, root({ amount: null }))).toBe(true);
  });

  test('assigned to me', () => {
    expect(evalScope({ in: [{ var: 'actor.id' }, { var: 'row.assignees' }] }, root({ assignees: ['u1'] }))).toBe(true);
    expect(evalScope({ in: [{ var: 'actor.id' }, { var: 'row.assignees' }] }, root({ assignees: ['u2'] }))).toBe(false);
  });

  test('null scope = all rows; true / false', () => {
    expect(evalScope(null, root({}))).toBe(true);
    expect(evalScope(true, root({}))).toBe(true);
    expect(evalScope(false, root({}))).toBe(false);
  });

  test('literal null is "is null" and "!=" otherwise is "is distinct from"', () => {
    expect(evalScope({ '==': [{ var: 'row.region' }, null] }, root({ region: null }))).toBe(true);
    expect(evalScope({ '==': [{ var: 'row.region' }, null] }, root({}))).toBe(true);
    expect(evalScope({ '!=': [{ var: 'row.region' }, null] }, root({ region: 'x' }))).toBe(true);
    expect(evalScope({ '!=': [{ var: 'row.region' }, 'south'] }, root({ region: null }))).toBe(true);
    expect(evalScope({ '==': [{ var: 'row.region' }, 'south'] }, root({ region: null }))).toBe(false);
  });

  test('numbers compare numerically across number / numeric string; no loose coercion', () => {
    expect(evalScope({ '==': [{ var: 'row.amount' }, 10] }, root({ amount: '10.00' }))).toBe(true);
    expect(evalScope({ '>': [{ var: 'row.amount' }, '9'] }, root({ amount: 10 }))).toBe(true);
    expect(evalScope({ '==': [{ var: 'row.approved' }, 1] }, root({ approved: true }))).toBe(false);
    expect(evalScope({ '==': [{ var: 'row.region' }, 0] }, root({ region: '' }))).toBe(false);
  });

  test('dates and datetimes compare as instants', () => {
    expect(evalScope({ '<': [{ var: 'row.due' }, '2026-02-01'] }, root({ due: '2026-01-15' }))).toBe(true);
    expect(evalScope({ '==': [{ var: 'row.at' }, '2026-01-01T05:30:00+05:30'] }, root({ at: '2026-01-01T00:00:00.000Z' }))).toBe(true);
    // a text column holding an ISO-looking value orders against a plain string as text (SQL: text comparison)
    expect(evalScope({ '>': [{ var: 'row.code' }, '2026-01-01'] }, root({ code: 'abc' }))).toBe(true);
  });

  test('in: literal list, multi_select membership, actor roles', () => {
    expect(evalScope({ in: [{ var: 'row.region' }, ['north', 'south']] }, root({ region: 'south' }))).toBe(true);
    expect(evalScope({ in: [{ var: 'row.region' }, ['north', null]] }, root({ region: null }))).toBe(false);
    expect(evalScope({ in: ['urgent', { var: 'row.tags' }] }, root({ tags: ['urgent', 'x'] }))).toBe(true);
    expect(evalScope({ in: ['urgent', { var: 'row.tags' }] }, root({ tags: null }))).toBe(false);
    expect(evalScope({ in: ['approver', { var: 'actor.roles' }] }, root({}, { roles: ['member', 'approver'] }))).toBe(true);
    expect(evalScope({ in: ['approver', { var: 'actor.roles' }] }, root({}))).toBe(false);
    expect(evalScope({ in: [{ var: 'row.region' }, { var: 'actor.attributes.regions' }] }, root({ region: 'x' }))).toBe(false);
  });

  test('one-level link traversal reads the linked row object; a link value alone is its id', () => {
    const owner = { '==': [{ var: 'row.vendor.owner' }, { var: 'actor.id' }] };
    expect(evalScope(owner, root({ vendor: { id: 'v1', owner: 'u1' } }))).toBe(true);
    expect(evalScope(owner, root({ vendor: null }))).toBe(false);
    expect(evalScope({ '==': [{ var: 'row.vendor.owner' }, null] }, root({ vendor: null }))).toBe(true);
    expect(evalScope({ '==': [{ var: 'row.vendor' }, 'v1'] }, root({ vendor: { id: 'v1', title: 'Acme' } }))).toBe(true);
  });

  test('status columns via row._status', () =>
    expect(evalScope({ '==': [{ var: 'row._status.stage' }, 'review'] }, root({ _status: { stage: 'review' } }))).toBe(true));

  test('and / or / ! nest with json-logic truthiness', () => {
    const s: JsonLogic = {
      or: [
        { and: [{ '==': [{ var: 'row.region' }, 'south'] }, { '!': { '<': [{ var: 'row.amount' }, 100] } }] },
        { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] },
      ],
    };
    expect(evalScope(s, root({ region: 'south', amount: 150, created_by: 'u2' }))).toBe(true);
    expect(evalScope(s, root({ region: 'south', amount: 50, created_by: 'u2' }))).toBe(false);
    expect(evalScope(s, root({ region: 'north', amount: 50, created_by: 'u1' }))).toBe(true);
  });

  test('operators outside the table keep json-logic semantics (transition conditions may use them)', () => {
    expect(evalScope({ '>': [{ '+': [{ var: 'row.a' }, 1] }, 2] }, root({ a: 2 }))).toBe(true);
    expect(evalScope({ if: [{ var: 'row.flag' }, true, false] }, root({ flag: 1 }))).toBe(true);
  });

  test('does not mutate the shared json-logic operators', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const jsonLogic = require('json-logic-js');
    expect(jsonLogic.apply({ '==': [1, '1'] })).toBe(true); // stock loose equality untouched
  });
});

describe('[access] derived actor lists in the evaluator', () => {
  const root = (row: Record<string, unknown>, actor: Partial<ScopeRoot['actor']> = {}): ScopeRoot => ({
    row: { id: 'r1', created_by: 'u9', assignees: [], _status: {}, ...row },
    actor: { id: 'u1', roles: [], attributes: {}, ...actor },
  });
  const team = { in: [{ var: 'row.created_by' }, { var: 'actor.team.reports_to' }] };

  test('membership in the resolved team; an empty team matches nothing', () => {
    expect(evalScope(team, root({}, { team: { reports_to: ['u9'] } }))).toBe(true);
    expect(evalScope(team, root({}, { team: { reports_to: ['u2'] } }))).toBe(false);
    expect(evalScope(team, root({}, { team: { reports_to: [] } }))).toBe(false);
  });

  test('row.assignees overlapping the list', () => {
    const rule = { in: [{ var: 'row.assignees' }, { var: 'actor.reports.reports_to' }] };
    expect(evalScope(rule, root({ assignees: ['u5', 'u2'] }, { reports: { reports_to: ['u2'] } }))).toBe(true);
    expect(evalScope(rule, root({ assignees: ['u5'] }, { reports: { reports_to: ['u2'] } }))).toBe(false);
    expect(evalScope(rule, root({ assignees: [] }, { reports: { reports_to: ['u2'] } }))).toBe(false);
  });

  test('[security] an unresolved list is derived_list_unresolved, never an empty list', () => {
    expect(() => evalScope(team, root({}))).toThrow(expect.objectContaining({ code: 'derived_list_unresolved' }));
    expect(() => evalScope(team, root({}, { team: {} }))).toThrow(expect.objectContaining({ code: 'derived_list_unresolved' }));
  });

  test('[security] a negated derived list is refused before it can widen access', () =>
    expect(() => evalScope({ '!': [team] }, root({}, { team: { reports_to: [] } }))).toThrow(expect.objectContaining({ code: 'scope_not_compilable' })));

  test('[security] a computed var path cannot reach a derived list or the actor object', () => {
    const computed = { '!': [{ var: { cat: ['actor.team.', 'reports_to'] } }] };
    expect(() => evalScope(computed, root({}, { team: { reports_to: [] } }))).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
  });

  test('an unrelated system actor (no user) resolves empty lists and matches nothing', async () => {
    const lists = await resolveDerivedLists(null, 'ws', null, { actorReports: ['reports_to'], actorTeam: ['reports_to'] });
    expect(lists).toEqual({ reports: { reports_to: [] }, team: { reports_to: [] }, truncated: [] });
    expect(evalScope(team, root({}, { id: null, team: lists.team }))).toBe(false);
  });

  test('an attribute key like __proto__ is an own property, never the prototype', async () => {
    const lists = await resolveDerivedLists(null, 'ws', null, { actorReports: [], actorTeam: ['__proto__'] });
    expect(Object.getPrototypeOf(lists.team)).toBe(Object.prototype);
    expect(Object.hasOwn(lists.team, '__proto__')).toBe(true);
  });
});
