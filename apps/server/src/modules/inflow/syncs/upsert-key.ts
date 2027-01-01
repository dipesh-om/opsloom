import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import type { TableMeta } from '@wb/types';

export interface UpsertKeyState {
  columnKey: string;
  unique: boolean;
  indexStatus: string | null;
}

/** Rev 7b F10: the key must be `unique` with a finished (`ready`) unique index, else `409 upsert_key_not_ready`. */
export function checkUpsertKeyState(s: UpsertKeyState): void {
  if (s.unique && s.indexStatus === 'ready') return;
  throw new PlatformError(
    'upsert_key_not_ready',
    s.unique
      ? `The unique index on "${s.columnKey}" is not ready (${s.indexStatus ?? 'unknown'}).`
      : `The upsert key column "${s.columnKey}" is not unique.`,
    { columnKey: s.columnKey, unique: s.unique, indexStatus: s.indexStatus },
  );
}

/**
 * Save-time and run-start check of the sync's upsert key (Rev 7b F10; Task 8's `startRun` and page 0 reuse it). The
 * catalog snapshot in `table` may be stale (an index can fail or a column lose `unique` after save), so the live
 * `unique` and `index_status` are re-read in `tx`. A column that is gone is `invalid_config`.
 */
export async function assertUpsertKeyReady(tx: Transaction<DB>, table: TableMeta, columnKey: string): Promise<void> {
  const row = (
    await sql<{ unique: boolean; index_status: string | null }>`
      select "unique", index_status from public.data_columns
      where workspace_id = ${table.table.workspaceId}::uuid and table_id = ${table.table.id}::uuid
        and key = ${columnKey} and deleted_at is null`.execute(tx)
  ).rows[0];
  if (!row) throw new PlatformError('invalid_config', `The upsert key column "${columnKey}" does not exist.`, { columnKey });
  checkUpsertKeyState({ columnKey, unique: row.unique, indexStatus: row.index_status });
}
