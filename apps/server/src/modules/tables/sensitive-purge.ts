import { parseSensitiveCell } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { SensitiveValueService } from '../../common/secrets/sensitive-value.service';
import { deletedColumnName, quoteIdent } from './ddl/physical';

/**
 * SP-CB-01: removes the vault rows (`sv:<ws>:<token>`) behind the sensitive cells of rows or columns that are about to be
 * physically deleted. Run it BEFORE the delete/drop, in the same transaction and as `wb_app` (the role that reads the table).
 * `rel` is the already-quoted relation; `columnId` limits it to one column (a purged column keeps its tombstone name).
 * Returns how many vault rows were removed. Never reads or logs a value: the cells hold tokens only.
 */
export async function purgeSensitiveValues(
  tx: Transaction<DB>,
  vault: SensitiveValueService | undefined,
  ws: string,
  tableId: string,
  rel: string,
  opts: { rowIds?: string[]; columnId?: string } = {},
): Promise<number> {
  const cols = (
    await sql<{ id: string; physical_name: string; deleted: boolean }>`
      select id, physical_name, deleted_at is not null as deleted from public.data_columns
      where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and type = 'sensitive'
        and (${opts.columnId ?? null}::uuid is null or id = ${opts.columnId ?? null}::uuid)`.execute(tx)
  ).rows;
  if (cols.length === 0) return 0;
  // fail closed: sensitive columns exist but there is no vault to clean, so the delete must not go on and orphan sealed values
  if (!vault) throw new Error('sensitive values cannot be removed right now');
  let removed = 0;
  for (const c of cols) {
    const phys = quoteIdent(c.deleted ? deletedColumnName(c.id) : c.physical_name);
    const rowFilter = opts.rowIds ? sql`where id = any(${opts.rowIds}::uuid[])` : sql``;
    const cells = (await sql<{ cell: string | null }>`select ${sql.raw(phys)} as cell from ${sql.raw(rel)} ${rowFilter}`.execute(tx)).rows;
    for (const { cell } of cells) {
      const token = parseSensitiveCell(cell)?.token;
      if (!token) continue;
      await vault.delete(tx, ws, token);
      removed++;
    }
  }
  return removed;
}
