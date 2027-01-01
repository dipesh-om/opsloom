import { accessKey, accessMatrix, type PackageModel } from '@wb/config-format';
import type { ColumnAccess, ColumnAccessLevel, ColumnType, TableAction } from '@wb/types';
import { columnLevelsWithVia } from '../access/levels';
import { tableMetaFixture } from '../access/scope/fixtures';

/** A small deterministic generator, so a failure replays from its seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

const TYPES: ColumnType[] = ['text', 'number', 'phone', 'email', 'date', 'status', 'currency', 'checkbox'];
const LEVELS: ColumnAccessLevel[] = ['hidden', 'masked', 'read', 'edit'];
const ACTION_SETS: TableAction[][] = [[], ['view'], ['view', 'edit'], ['edit'], ['view', 'comment']];

describe('[access] the config access matrix agrees with the access resolver', () => {
  test.each(Array.from({ length: 40 }, (_, i) => i + 1))('seed %i: every role/column level matches columnLevelsWithVia', (seed) => {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const specs: Record<string, ColumnType> = {};
    for (let i = 0; i < 6; i++) specs[`c${i}`] = pick(TYPES);
    const t = tableMetaFixture(specs);
    // two calculated columns reading others (one may read the other)
    const calcKeys = ['c4', 'c5'];
    const reads: Record<string, string[]> = { c4: [pick(['c0', 'c1', 'c2'])], c5: [pick(['c1', 'c3', 'c4'])] };
    for (const k of calcKeys) {
      const col = t.columnsByKey.get(k)!;
      col.calc = { rule: 'r', pin: null, inputs: Object.fromEntries(reads[k]!.map((c) => [`i_${c}`, { column: c }])), asOf: null };
      col.calcHiddenOverride = false;
    }
    const roles = ['alpha', 'beta', 'gamma'];
    const grants = roles.map((role) => ({ role, actions: pick(ACTION_SETS) }));
    const explicit: ColumnAccess[] = [];
    const rows: { column: string; role: string; level: ColumnAccessLevel }[] = [];
    for (const role of roles) {
      for (const key of Object.keys(specs)) {
        if (r() < 0.35) {
          const level = pick(LEVELS);
          explicit.push({ tableId: t.table.id, columnId: t.columnsByKey.get(key)!.id, roleKey: role, level });
          rows.push({ column: key, role, level });
        }
      }
    }
    const model = {
      roles: Object.fromEntries(roles.map((role) => [role, { key: role, name: role, permissions: [] }])),
      tables: {
        orders: {
          table: {
            key: 'orders',
            module: 'm',
            columns: Object.entries(specs).map(([key, type]) => ({ key, type, ...(t.columnsByKey.get(key)!.calc ? { calc: t.columnsByKey.get(key)!.calc } : {}) })),
          },
          access: { grants: grants.map((g) => ({ role: g.role, actions: g.actions })), columns: rows },
        },
      },
    } as unknown as PackageModel;
    const matrix = accessMatrix(model);
    for (const g of grants) {
      const info = columnLevelsWithVia(t, [{ roleKey: g.role, actions: g.actions }], explicit);
      for (const key of Object.keys(specs)) {
        const v = info[key]!;
        const expected = v.masked ? 'masked' : v.level;
        expect({ role: g.role, key, level: matrix.get(accessKey(g.role, 'orders', key)) }).toEqual({ role: g.role, key, level: expected });
      }
    }
  });
});
