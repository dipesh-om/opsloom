import type { Change } from './diff.ts';
import type { ObjectKind } from './model.ts';

/**
 * Apply rank per kind: roles, attributes, settings, tables (table then columns), config rows, connectors, inflows, functions, rules, forms,
 * workflows (states and transitions after their workflow; modules, a part of the workspace settings, before roles and tables, which reference them),
 * reports, access (tableAccess grants on tables), views, access tests.
 */
export const RANK: Record<ObjectKind, number> = {
  module: -1, role: 0, attribute: 1, settings: 2, table: 3, column: 3.5, rows: 4, connector: 5, operation: 5, inflow: 6, function: 7, rule: 8, form: 9,
  workflow: 10, state: 10.1, transition: 10.2, report: 11, tableAccess: 12, view: 13, accessTest: 14, environment: 15,
};
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Adds, changes and renames in rank order (ties by id); removes after all of them, in reverse rank (ties reverse by id). */
export function orderChanges(changes: Change[]): Change[] {
  const live = changes.filter((c) => c.op !== 'remove').sort((a, b) => RANK[a.kind] - RANK[b.kind] || cmp(a.id, b.id));
  const gone = changes.filter((c) => c.op === 'remove').sort((a, b) => RANK[b.kind] - RANK[a.kind] || cmp(b.id, a.id));
  return [...live, ...gone];
}
