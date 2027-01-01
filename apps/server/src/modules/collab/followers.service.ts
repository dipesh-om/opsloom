import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

export type FollowReason = 'manual' | 'author' | 'assignee' | 'mention';

/** Track P Task 3: `row_followers` (pk `(workspace_id, table_id, row_id, user_id)`; the first reason is kept). Row ids are unique only per table, so every read/delete also filters `table_id`. */
@Injectable()
export class FollowersService {
  /** No-op when the table is gone (an event delivered after its table was dropped must not fail on the FK and be retried to the dead letter). */
  async follow(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, userId: string, reason: FollowReason): Promise<void> {
    await sql`
      insert into public.row_followers (workspace_id, table_id, row_id, user_id, reason)
      select ${ws}::uuid, ${tableId}::uuid, ${rowId}::uuid, ${userId}::uuid, ${reason}
      where exists (select 1 from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid)
      on conflict (workspace_id, table_id, row_id, user_id) do nothing`.execute(tx);
  }

  async unfollow(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, userId: string): Promise<void> {
    await sql`delete from public.row_followers where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = ${rowId}::uuid and user_id = ${userId}::uuid`.execute(tx);
  }

  async followerIds(tx: Transaction<DB>, ws: string, tableId: string, rowId: string): Promise<string[]> {
    const r = await sql<{ user_id: string }>`
      select user_id from public.row_followers where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = ${rowId}::uuid order by user_id`.execute(tx);
    return r.rows.map((x) => x.user_id);
  }
}
