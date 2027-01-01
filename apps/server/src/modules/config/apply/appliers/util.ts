import { isDeepStrictEqual } from 'node:util';
import type { Change } from '@wb/config-format';
import { withRole } from '../../../tables/ddl/ddl-executor';
import type { ApplyEnv } from '../kind-applier';

/** Runs `fn` as `wb_app` (the role metadata writes belong to, RLS applying) inside the apply's `wb_ddl` transaction. */
export const asApp = <T>(env: ApplyEnv, fn: () => Promise<T>): Promise<T> => withRole(env.tx, 'wb_app', fn);

export const same = (a: unknown, b: unknown): boolean => isDeepStrictEqual(a, b);

/** `table.part` to its two parts (a column or view id of the diff: `<table>.<key>`). */
export function splitKey(key: string): [string, string] {
  const i = key.indexOf('.');
  return [key.slice(0, i), key.slice(i + 1)];
}

/** Whether `change` removes an object that goes with a table this apply removes (its columns, its access, its views): the table's archive covers them. */
export function goneWithTable(change: Change, removedTables: ReadonlySet<string>): boolean {
  if (change.op !== 'remove') return false;
  if (change.kind === 'column' || change.kind === 'view') return removedTables.has(splitKey(change.key)[0]);
  if (change.kind === 'tableAccess' || change.kind === 'rows') return removedTables.has(change.key);
  return false;
}
