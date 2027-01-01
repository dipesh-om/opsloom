import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { withRole } from './ddl-executor';

/**
 * (Rev 7b F11) Maintains `data_tables.ddl_in_progress`: set around a shadow-column swap (Task 15b) and an
 * `ADD CONSTRAINT … USING INDEX` attach (Task 15a), so N's router sends that workspace's reads to the primary until
 * every replica has replayed the DDL's commit. At most ONE table per workspace holds the flag at a time, which
 * staggers swaps of different tables. Both methods run in the caller's transaction as `wb_app` (tenant wall applies;
 * `withRole` restores the caller's role) and must be committed before the DDL they guard (`begin`) / after the
 * replay check (`end`).
 */
@Injectable()
export class SwapGuard {
  /**
   * Takes the workspace's swap slot for `tableId`: under `pg_advisory_xact_lock(hashtextextended('ddl_swap:' || ws, 0))`
   * sets the flag unless ANOTHER table of the workspace holds it. True when this table now holds the flag (also when
   * it already did); false = staggered, try again later. An unknown table is false.
   */
  async begin(tx: Transaction<DB>, ctx: TenantContext, tableId: string): Promise<boolean> {
    const ws = ctx.workspaceId;
    return withRole(tx, 'wb_app', async () => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${'ddl_swap:' + ws}, 0))`.execute(tx);
      const flagged = await sql<{ id: string }>`
        update public.data_tables set ddl_in_progress = true
        where workspace_id = ${ws}::uuid and id = ${tableId}::uuid
          and not exists (select 1 from public.data_tables o where o.workspace_id = ${ws}::uuid and o.ddl_in_progress and o.id <> ${tableId}::uuid)
        returning id`.execute(tx);
      if (flagged.rows.length > 0) return true;
      const held = await sql`select 1 from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid and ddl_in_progress`.execute(tx);
      return held.rows.length > 0;
    });
  }

  /**
   * Whether `tableId` still holds the flag, under the same workspace lock as `begin`/`end`: called inside the DDL
   * transaction it guards, so an `end` by another job of the same table waits until that DDL committed (the flag is
   * per table, so two jobs of one table share it and the first to finish clears it).
   */
  async holds(tx: Transaction<DB>, ctx: TenantContext, tableId: string): Promise<boolean> {
    const ws = ctx.workspaceId;
    return withRole(tx, 'wb_app', async () => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${'ddl_swap:' + ws}, 0))`.execute(tx);
      const held = await sql`select 1 from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid and ddl_in_progress`.execute(tx);
      return held.rows.length > 0;
    });
  }

  /** Clears the flag of `tableId` (idempotent), under the workspace lock of `begin`/`holds`. */
  async end(tx: Transaction<DB>, ctx: TenantContext, tableId: string): Promise<void> {
    await withRole(tx, 'wb_app', async () => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${'ddl_swap:' + ctx.workspaceId}, 0))`.execute(tx);
      await sql`
        update public.data_tables set ddl_in_progress = false
        where workspace_id = ${ctx.workspaceId}::uuid and id = ${tableId}::uuid and ddl_in_progress`.execute(tx);
    });
  }
}
