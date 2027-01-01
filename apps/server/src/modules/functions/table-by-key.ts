// Track L: key -> table lookup for bindings (`Binding.table`/`Binding.tables` are table KEYS, 02 §5 `functions.ts`).
// A's `TableCatalog` is id-keyed only (`load`, `loadByColumn`), and 02 freezes no key lookup, so L resolves the key
// itself, in the caller's transaction, then loads the table through the real catalog (`03-interface-resolutions.md`,
// Track L notes, "Stand-in swap").
import type { ColumnDTO, TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { notFound } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import type { TableCatalog } from '../tables/table-catalog';

/** The live table `key` of `workspaceId` (an archived or unknown key, or one the tenant wall hides, is `not_found`). */
export async function loadTableByKey(catalog: TableCatalog, tx: Transaction<DB>, workspaceId: string, key: string): Promise<TableMeta> {
  const row = (
    await sql<{ id: string }>`
      select id from public.data_tables
      where workspace_id = ${workspaceId}::uuid and key = ${key} and archived_at is null`.execute(tx)
  ).rows[0];
  if (!row) throw notFound();
  return catalog.load(tx, row.id, { workspaceId });
}

/**
 * Table key -> columns over the real catalog, used by `bindingsSchema` (Q6): the table's live, non-system columns
 * (the ones a `RowView.values` can carry) of `workspaceId`.
 */
export function tableColumnsLoader(catalog: TableCatalog, workspaceId: string): (tx: Transaction<DB>, tableKey: string) => Promise<ColumnDTO[]> {
  return async (tx, tableKey) => {
    const meta = await loadTableByKey(catalog, tx, workspaceId, tableKey);
    return [...meta.columnsByKey.values()].filter((c) => !c.isSystem && c.deletedAt === null);
  };
}
