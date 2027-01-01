import type { SyncMapping } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';

export interface MatchColumnState {
  columnKey: string;
  unique: boolean;
  indexStatus: string | null;
}

/** The match column must be `unique` with a finished (`ready`) unique index, else `409 match_column_not_ready` (as `checkUpsertKeyState`). */
export function checkMatchColumnState(s: MatchColumnState): void {
  if (s.unique && s.indexStatus === 'ready') return;
  throw new PlatformError(
    'match_column_not_ready',
    s.unique ? `The unique index on "${s.columnKey}" is not ready (${s.indexStatus ?? 'unknown'}).` : `The match column "${s.columnKey}" is not unique.`,
    { columnKey: s.columnKey, unique: s.unique, indexStatus: s.indexStatus },
  );
}

/**
 * Run-start check of every `matchBy` column: a column can lose `unique`, or its index can fail, after the sync was saved,
 * so the live `unique` and `index_status` are re-read in `tx`. A column that is gone is `invalid_config`.
 */
export async function assertMatchColumnsReady(tx: Transaction<DB>, ws: string, mapping: SyncMapping[]): Promise<void> {
  for (const entry of mapping) {
    if (!entry.matchBy) continue;
    const row = (
      await sql<{ key: string; unique: boolean; index_status: string | null }>`
        select key, "unique", index_status from public.data_columns
        where workspace_id = ${ws}::uuid and id = ${entry.matchBy.columnId}::uuid and deleted_at is null`.execute(tx)
    ).rows[0];
    if (!row) throw new PlatformError('invalid_config', 'The match column does not exist.', { columnId: entry.matchBy.columnId });
    checkMatchColumnState({ columnKey: row.key, unique: row.unique, indexStatus: row.index_status });
  }
}
