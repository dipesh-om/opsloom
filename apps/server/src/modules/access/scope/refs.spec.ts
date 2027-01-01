import { assertDerivedPlacement, findRuleCall, scopeRefs } from './refs';
import { evalScope } from './evaluate';

describe('[access] scope reference scanner', () => {
  test('collects row vars, actor attributes and role literals', () =>
    expect(
      scopeRefs({ and: [{ '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] }, { in: ['approver', { var: 'actor.roles' }] }] }),
    ).toEqual({ rowVars: ['row.region'], actorAttributes: ['region'], roles: ['approver'], actorReports: [], actorTeam: [] }));

  test('de-duplicates in first-seen order; var with a default, nested paths, arrays and scoped operators', () =>
    expect(
      scopeRefs({
        or: [
          { '==': [{ var: ['row.region', 'x'] }, { var: 'actor.attributes.region' }] },
          { in: [{ var: 'actor.attributes.hubs.0' }, { var: 'row.hubs' }] },
          { some: [{ var: 'row.items' }, { '==': [{ var: 'actor.attributes.region2' }, 1] }] },
          { in: ['clerk', { var: 'actor.roles' }] },
          { in: ['clerk', { var: 'actor.roles' }] },
          { '==': [{ var: 'row.region' }, 'south'] },
        ],
      }),
    ).toEqual({ rowVars: ['row.region', 'row.hubs', 'row.items'], actorAttributes: ['region', 'hubs', 'region2'], roles: ['clerk'], actorReports: [], actorTeam: [] }));

  test('literals that only look like refs, non-role `in`, booleans and null', () => {
    expect(scopeRefs({ '==': ['actor.attributes.region', { var: 'actor.id' }] })).toEqual({ rowVars: [], actorAttributes: [], roles: [], actorReports: [], actorTeam: [] });
    expect(scopeRefs({ in: ['approver', ['approver', 'clerk']] })).toEqual({ rowVars: [], actorAttributes: [], roles: [], actorReports: [], actorTeam: [] });
    expect(scopeRefs({ in: [{ var: 'actor.id' }, { var: 'actor.roles' }] })).toEqual({ rowVars: [], actorAttributes: [], roles: [], actorReports: [], actorTeam: [] });
    expect(scopeRefs(true)).toEqual({ rowVars: [], actorAttributes: [], roles: [], actorReports: [], actorTeam: [] });
    expect(scopeRefs(null)).toEqual({ rowVars: [], actorAttributes: [], roles: [], actorReports: [], actorTeam: [] });
  });
});

describe('[rules] findRuleCall limits', () => {
  test('[rules] a condition past the node limit throws invalid_definition instead of answering null', () => {
    const big = Array.from({ length: 1_100 }, () => Array.from({ length: 1_000 }, () => 0));
    expect(() => findRuleCall(big)).toThrow(expect.objectContaining({ code: 'invalid_definition' }));
    expect(findRuleCall({ and: [1, { rule: ['a', {}] }] })).toBe('rule');
  });
});

describe('[rules] evalScope refuses rule calls', () => {
  test('[rules] a rule or param operator is 422 invalid_definition, not whatever the evaluator does', () => {
    expect(() => evalScope({ '==': [{ rule: ['limit', {}] }, true] } as never, { row: {}, actor: {} } as never)).toThrow(expect.objectContaining({ code: 'invalid_definition', message: 'Access conditions cannot call rules' }));
    expect(evalScope({ '==': [1, 1] } as never, { row: {}, actor: {} } as never)).toBe(true);
  });
});

describe('[access] derived actor lists in scope refs', () => {
  const inList = (list: string, needle: unknown = { var: 'row.owner' }) => ({ in: [needle, { var: `actor.${list}.reports_to` }] });

  test('scopeRefs reports derived keys separately and counts them as attribute reads', () =>
    expect(scopeRefs({ or: [inList('reports'), inList('team'), inList('team')] })).toEqual({
      rowVars: ['row.owner'],
      actorAttributes: ['reports_to'],
      roles: [],
      actorReports: ['reports_to'],
      actorTeam: ['reports_to'],
    }));

  test('[security] a derived list may grant at the root and under and/or only', () => {
    for (const ok of [inList('team'), { and: [inList('reports'), { '==': [{ var: 'row.a' }, 1] }] }, { or: [inList('team'), { and: [inList('reports'), true] }] }]) {
      expect(() => assertDerivedPlacement(ok)).not.toThrow();
    }
  });

  test.each([
    ['!', { '!': [inList('team')] }],
    ['!!', { '!!': [inList('team')] }],
    ['!=', { '!=': [inList('team'), true] }],
    ['== bool', { '==': [inList('team'), false] }],
    ['not under and', { and: [{ '!': [inList('reports')] }, true] }],
    ['if condition', { if: [inList('team'), true, false] }],
    ['comparison', { '>': [{ var: 'actor.team.reports_to' }, 1] }],
    ['map', { map: [{ var: 'actor.team.reports_to' }, { var: '' }] }],
    ['bare var', { var: 'actor.reports.reports_to' }],
  ])('[security] derived lists are refused under %s (scope_not_compilable)', (_n, rule) =>
    expect(() => assertDerivedPlacement(rule)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' })));

  test('an if branch follows the if position; a deny context refuses everything', () => {
    expect(() => assertDerivedPlacement({ if: [{ '==': [1, 1] }, inList('team'), false] })).not.toThrow();
    expect(() => assertDerivedPlacement({ '!': [{ if: [true, inList('team'), false] }] })).toThrow();
    expect(() => assertDerivedPlacement(inList('team'), false)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' }));
  });

  test.each([
    ['a concatenated path', { in: [{ var: 'row.owner' }, { var: { cat: ['actor.team.', 'reports_to'] } }] }],
    ['a computed path with a default', { '!': [{ var: [{ cat: ['actor.', 'team.x'] }, []] }] }],
    ['the whole actor', { '!': [{ var: 'actor' }] }],
    ['the whole team object', { '!': [{ var: 'actor.team' }] }],
  ])('[security] %s is refused in an access condition (scope_not_compilable)', (_n, rule) =>
    expect(() => assertDerivedPlacement(rule)).toThrow(expect.objectContaining({ code: 'scope_not_compilable' })));

  test('literal and numeric var paths, including inside map, stay legal', () => {
    expect(() => assertDerivedPlacement({ map: [{ var: 'row.items' }, { var: '' }] })).not.toThrow();
    expect(() => assertDerivedPlacement({ '==': [{ var: ['actor.attributes.region', 'x'] }, { var: 0 }] })).not.toThrow();
  });
});
