// Retyping a column must not break the calculated columns and row checks that read it (or the column itself when it is
// calculated). Only NEW problems count: whatever the old type already failed on does not block the change.
import type { ColumnDTO, Problem, TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { type CalcResolver, readersOf, validateCalc, validateChecks } from './calc-spec';

const sig = (p: Problem): string => `${p.code}|${p.path ?? ''}|${p.message}`;
const errors = (ps: Problem[]): Problem[] => ps.filter((p) => p.level === 'error');

/** Problems a retype of `column` to `newType` introduces, split into calculated columns and row checks. Runs as `wb_app`. */
export async function retypeProblems(
  tx: Transaction<DB>,
  meta: TableMeta,
  column: { id: string; key: string },
  newType: ColumnDTO['type'],
  resolver: CalcResolver,
): Promise<{ calc: Problem[]; check: Problem[] }> {
  const retyped = new Map([...meta.columnsByKey].map(([k, c]) => [k, c.id === column.id ? { ...c, type: newType } : c]));
  const after = { ...meta, columnsByKey: retyped } as TableMeta;
  const { calcs, checks } = await readersOf(tx, meta, column.key, resolver);
  const affected = new Map(calcs.map((c) => [c.key, c]));
  const own = meta.columnsByKey.get(column.key);
  if (own?.calc) affected.set(column.key, own);
  const calc: Problem[] = [];
  for (const c of affected.values()) {
    const before = new Set((await validateCalc(tx, meta, c.key, c.calc!, resolver)).map(sig));
    calc.push(...errors(await validateCalc(tx, after, c.key, c.calc!, resolver)).filter((p) => !before.has(sig(p))));
  }
  let check: Problem[] = [];
  if (checks.length > 0) {
    const before = new Set((await validateChecks(tx, meta, checks, resolver)).map(sig));
    check = errors(await validateChecks(tx, after, checks, resolver)).filter((p) => !before.has(sig(p)));
  }
  return { calc, check };
}
