import type { TableAccessFile } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { UNEXPORTED_ROLE_KEYS } from './export-workspace';
import type { IdKeys } from './id-keys';

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `tables/<table>/access.yaml` for every table, by table id: table grants per role and explicit column levels per role. Grants of `owner`
 * and `admin` are not written (they are not roles of the package). An inherited column level is simply not stored, so not listed.
 */
export async function exportAccess(tx: Transaction<DB>, ws: string, ik: IdKeys, columnKeys: ReadonlyMap<string, string>): Promise<Map<string, TableAccessFile>> {
  const grants = (
    await sql<{ table_id: string; role_key: string; actions: string[]; scopes: Record<string, unknown> | null }>`
      select table_id, role_key, actions, scopes from public.table_access where workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;
  const levels = (
    await sql<{ table_id: string; column_id: string; role_key: string; level: string }>`
      select table_id, column_id, role_key, level from public.column_access where workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;
  const out = new Map<string, TableAccessFile>();
  const of = (tableId: string): TableAccessFile => {
    let a = out.get(tableId);
    if (!a) out.set(tableId, (a = { grants: [], columns: [] }));
    return a;
  };
  for (const g of grants) {
    if (UNEXPORTED_ROLE_KEYS.has(g.role_key)) continue;
    of(g.table_id).grants.push({
      role: ik.role(g.role_key),
      actions: [...g.actions].sort(byText) as TableAccessFile['grants'][number]['actions'],
      ...(g.scopes && Object.keys(g.scopes).length > 0 ? { scopes: g.scopes as TableAccessFile['grants'][number]['scopes'] } : {}),
    });
  }
  for (const l of levels) {
    const column = columnKeys.get(l.column_id);
    if (UNEXPORTED_ROLE_KEYS.has(l.role_key) || column === undefined) continue; // a deleted column keeps no access
    of(l.table_id).columns.push({ column, role: ik.role(l.role_key), level: l.level as TableAccessFile['columns'][number]['level'] });
  }
  for (const a of out.values()) {
    a.grants.sort((x, y) => byText(x.role, y.role));
    a.columns.sort((x, y) => byText(x.column, y.column) || byText(x.role, y.role));
  }
  return out;
}
