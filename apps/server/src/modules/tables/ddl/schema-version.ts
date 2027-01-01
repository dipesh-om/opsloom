import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { withRole } from './ddl-executor';

/**
 * The only writer of `data_tables.schema_version` (readable-physical-names spec, "How DDL bumps it"). Call it inside the
 * `withDdl` transaction of every DDL that adds, retypes, swaps or drops a column a query can name (or renames anything
 * that changes a physical name), under the table's exclusive advisory lock, so the catalog change and the bump commit
 * together. Returns the new version. Runs as `wb_app` whatever the current role (restored afterwards); the table must
 * be visible to the transaction's actor, else `not_found`.
 *
 * Hazard: a guarded statement, or `RowWriter.write`, in the same DDL transaction AFTER the bump, with a meta loaded
 * BEFORE it, gets WB001 (the meta carries the old version). Make the bump the last step, or reload the meta after it.
 * Setting required / unique / options and building indexes change no name or type: they never bump.
 */
export async function bumpSchemaVersion(tx: Transaction<DB>, tableId: string): Promise<number> {
  const r = await withRole(tx, 'wb_app', async () =>
    (
      await sql<{ schema_version: string }>`
        update public.data_tables set schema_version = schema_version + 1
        where id = ${tableId}::uuid returning schema_version`.execute(tx)
    ).rows[0],
  );
  if (!r) throw new PlatformError('not_found', 'Not found');
  return Number(r.schema_version);
}
