import type { JsonLogic } from '@wb/types';
import { evalHubScope, hubScopeBadOps, hubScopeVarPaths } from './hub-scope';
import type { ScopeRoot } from './evaluate';

const root = (row: Record<string, unknown>, attributes: Record<string, unknown>): ScopeRoot => ({ row, run: {}, input: {}, actor: { id: 'u', roles: [], attributes } }) as unknown as ScopeRoot;
const mine: JsonLogic = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };

describe('[access] hub scope evaluation', () => {
  test('[access] holds on a match and fails on a mismatch', () => {
    expect(evalHubScope(mine, root({ hub: 'north' }, { hub: 'north' }))).toBe(true);
    expect(evalHubScope(mine, root({ hub: 'south' }, { hub: 'north' }))).toBe(false);
  });

  test('[access] a missing attribute or column fails closed, also when both are missing', () => {
    expect(evalHubScope(mine, root({ hub: 'north' }, {}))).toBe(false);
    expect(evalHubScope(mine, root({}, { hub: 'north' }))).toBe(false);
    expect(evalHubScope(mine, root({ hub: null }, {}))).toBe(false);
    expect(evalHubScope(mine, root({ hub: '' }, { hub: '' }))).toBe(false);
  });

  test('[access] negating operators are refused and evaluate to false', () => {
    for (const rule of [{ '!=': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] }, { '!': [{ '==': [{ var: 'row.hub' }, 'x'] }] }, { '!!': [{ var: 'row.hub' }] }, { if: [true, true, false] }] as JsonLogic[]) {
      expect(hubScopeBadOps(rule).length).toBeGreaterThan(0);
      expect(evalHubScope(rule, root({ hub: 'a' }, { hub: 'b' }))).toBe(false);
    }
    expect(hubScopeBadOps({ or: [mine, { in: [{ var: 'row.hub' }, ['a', 'b']] }] })).toEqual([]);
  });

  test('[access] lists the variable paths of a rule', () => {
    expect(hubScopeVarPaths({ and: [mine, { '>': [{ var: ['row.n', 0] }, 1] }] })).toEqual(['row.hub', 'actor.attributes.hub', 'row.n']);
  });

  test('a variable whose path is computed is refused', () => {
    expect(hubScopeBadOps({ '==': [{ var: { cat: ['row.', 'hub'] } }, 'x'] } as never)).toEqual(['var (a computed path)']);
    expect(hubScopeBadOps({ '==': [{ var: ['row.hub', 'd'] }, 'x'] } as never)).toEqual([]);
  });
});
