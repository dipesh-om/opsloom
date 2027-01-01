import { systemContext } from '../../common/request-context';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { COMMIT_LSN, type CommitLsnPort } from '../../common/db/commit-lsn.port';
import { SensitiveValueService } from '../../common/secrets/sensitive-value.service';
import { StorageService } from '../../common/storage/storage.service';
import { ReplicaRouter } from '../../db/replica-router';
import { RetryLaterError } from '../jobs/retry-later.error';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { EventBus } from '../jobs/event-bus';
import { DdlExecutor } from './ddl/ddl-executor';
import { dropShadowColumnSql, dropShadowTriggerSql, rowTriggerConfig } from './ddl/ddl-builder';
import { deletedColumnName, qualifiedName, quoteIdent, tableRef } from './ddl/physical';
import { SwapGuard } from './ddl/swap-guard';
import { purgeSensitiveValues } from './sensitive-purge';
import { TableCatalog } from './table-catalog';
import { WorkspaceSchemas } from './workspace-schemas';

/** Rows recomputed per `update` in `purge_column`'s search_text pass (02 §3 Task 9). */
const SEARCH_TEXT_BATCH = 5000;

interface PurgeColumnPayload {
  tableId: string;
  columnId: string;
  /** `deleteColumn` took `ddl_in_progress` for the tombstone rename: clear it once the replicas replayed it. */
  flagged?: boolean;
}


/** Seconds before `purge_column` asks again whether the replicas replayed the delete (no attempt is consumed). */
const REPLAY_RETRY_SECONDS = 2;

interface PurgeTablePayload {
  tableId: string;
}

interface PurgeRowsPayload {
  tableId: string;
  rowIds: string[];
}

/**
 * `wb_maintenance` handler for `purge_column`, `purge_table` and `purge_rows` (02 §3 TablesModule Task 9), N's
 * single-phase `QueueHandler` (`@QueueConsumer`): called with the job's own transaction (`ctx.tx`, N's runner opens it
 * as `withWorker`); this class itself takes the per-table advisory lock and switches to `wb_ddl` for its DDL.
 * `EventBus.dispatch` fans `purge_table`/`purge_rows` out to the subscribers (P's collab purge) in that transaction.
 * One message per workspace at a time (`perWorkspaceConcurrency: 1`): the purges take the table's advisory lock anyway.
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: ['purge_column', 'purge_table', 'purge_rows'], perWorkspaceConcurrency: 1 })
export class PurgeConsumer implements QueueHandler {
  constructor(
    private readonly ddl: DdlExecutor,
    private readonly catalog: TableCatalog,
    private readonly events: EventBus,
    @Optional() private readonly storage?: StorageService,
    @Optional() private readonly swap?: SwapGuard,
    @Optional() private readonly router?: ReplicaRouter,
    @Optional() @Inject(COMMIT_LSN) private readonly commitLsn?: CommitLsnPort,
    @Optional() private readonly vault?: SensitiveValueService,
  ) {}

  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    if (msg.kind === 'purge_column') return this.#purgeColumn(msg, ctx);
    if (msg.kind === 'purge_table') return this.#purgeTable(msg, ctx);
    if (msg.kind === 'purge_rows') return this.#purgeRows(msg, ctx);
    return undefined; // not ours (a future wb_maintenance kind, e.g. Task 15a's build_index / change_type_backfill)
  }

  /**
   * Drops the tombstoned physical column `d_<hex>` (a soft delete renamed it; its indexes/checks/FK go with it, a plain
   * `drop column` cascades to anything that depends solely on it) under the table's exclusive lock, and recomputes
   * `search_text` for every row in batches of `SEARCH_TEXT_BATCH`, as a maintenance update: it touches no user column
   * (none is in the trigger's `keys`) or `archived_at`, so `wb_row_before` leaves `version`/`updated_at`/`updated_by`
   * untouched and `wb_row_after` writes no `row_history`. Dropping a `d_` column bumps no schema version: no compiled
   * query can name it. The key was freed at delete time, so a new live column of the same key is never touched here:
   * only the `d_<its own id hex>` name is dropped, and only while the column row is still soft-deleted. The table may
   * already be gone (a `purge_table` job raced ahead of this one, or a repeat delivery): then this is a no-op.
   */
  async #purgeColumn(msg: QueueMessage, ctx: JobContext): Promise<void> {
    const { tableId, columnId, flagged } = msg.payload as PurgeColumnPayload;
    const ws = msg.workspaceId;
    if (flagged) await this.#release(ws, tableId, ctx);
    await sql`select pg_advisory_xact_lock(hashtextextended(${tableId}::text, 0))`.execute(ctx.tx);
    // the stored names, read under the lock; the column row outlives its soft delete, and is gone only with its table
    const stored = await this.ddl.withRole(ctx.tx, 'wb_app', async () => {
      const row = (
        await sql<{ tbl: string; deleted: boolean }>`
          select t.physical_name tbl, c.deleted_at is not null deleted from public.data_columns c
          join public.data_tables t on t.workspace_id = c.workspace_id and t.id = c.table_id
          where c.workspace_id = ${ws}::uuid and c.id = ${columnId}::uuid and c.table_id = ${tableId}::uuid`.execute(ctx.tx)
      ).rows[0];
      return row && { ...row, schema: await WorkspaceSchemas.of(ctx.tx, ws) }; // wb_ddl cannot read public.workspaces
    });
    if (!stored) return;
    const rel = qualifiedName(stored.schema, stored.tbl);
    // SP-CB-01: a purged sensitive column takes its vault rows with it
    await this.ddl.withRole(ctx.tx, 'wb_app', async () => {
      const live = (await sql<{ reg: string | null }>`select to_regclass(${rel}) reg`.execute(ctx.tx)).rows[0]?.reg;
      if (live != null) await purgeSensitiveValues(ctx.tx, this.vault, ws, tableId, rel, { columnId });
    });
    await this.ddl.withRole(ctx.tx, 'wb_ddl', async () => {
      const exists = (await sql<{ reg: string | null }>`select to_regclass(${rel}) reg`.execute(ctx.tx)).rows[0]?.reg;
      if (exists == null) return;
      // (Task 15b) a column deleted mid type change: its shadow trigger, function and column go first (the trigger
      // fires on writes to the column being dropped and assigns to the shadow column)
      const table = { id: tableId, schema: stored.schema, physicalName: stored.tbl };
      await this.ddl.run(ctx.tx, [
        ...dropShadowTriggerSql(table, { id: columnId }),
        ...dropShadowColumnSql(table, { id: columnId }),
        ...(stored.deleted ? [`alter table ${rel} drop column if exists ${quoteIdent(deletedColumnName(columnId))}`] : []),
      ]);
      await this.#recomputeSearchText(ctx.tx, ws, tableId);
    });
  }

  /**
   * The release of `deleteColumn`'s `ddl_in_progress`: waits (a retry that consumes no attempt) until every replica in
   * rotation replayed an LSN at or after the delete's commit, then clears the flag. Without a router (a unit test) the
   * flag is cleared at once.
   */
  async #release(ws: string, tableId: string, ctx: JobContext): Promise<void> {
    if (this.router && this.commitLsn) {
      const lsn =
        (await this.commitLsn.lastCommitLsn()) ??
        (await this.ddl.withRole(ctx.tx, 'wb_app', async () => (await sql<{ lsn: string }>`select pg_current_wal_lsn()::text lsn`.execute(ctx.tx)).rows[0].lsn));
      if (!(await this.router.replayedPast(lsn))) throw new RetryLaterError(REPLAY_RETRY_SECONDS, 'replica_replay', { countsAsAttempt: false });
    }
    await this.swap?.end(ctx.tx, systemContext(ws, ctx.requestId), tableId);
  }

  /**
   * Runs as `wb_ddl` (the table owner), which cannot execute `private.assert_schema_version` (granted to `wb_app` only), so
   * the statements carry no guard: the table's EXCLUSIVE advisory lock, held since `#purgeColumn` began, keeps any DDL (and so
   * any name change) from committing, and the names are the stored ones.
   */
  async #recomputeSearchText(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    const meta = await this.catalog.load(tx, tableId, { workspaceId: ws }); // already excludes the deleted column
    const cfg = JSON.stringify(rowTriggerConfig(meta));
    // table-ref-lint: guard-covered (wb_ddl cannot run the guard; the exclusive advisory lock is held, see above)
    const { rel } = tableRef(meta);
    let cursor: string | null = null;
    for (;;) {
      const ids = (
        await sql<{ id: string }>`
          select id from ${rel}
          where ${cursor === null ? sql`true` : sql`id > ${cursor}::uuid`}
          order by id limit ${SEARCH_TEXT_BATCH}`.execute(tx)
      ).rows.map((r) => r.id);
      if (ids.length === 0) return;
      await sql`
        update ${rel} as r set search_text = private.row_search_text(${cfg}::jsonb, to_jsonb(r.*))
        where id = any(${ids}::uuid[])`.execute(tx);
      if (ids.length < SEARCH_TEXT_BATCH) return;
      cursor = ids[ids.length - 1] as string;
    }
  }

  /**
   * The physical table and `data_tables` row are already gone by the time this job runs (`TablesService.purgeTable`
   * drops them synchronously, in the same transaction that enqueues this message) — this handler only removes
   * Storage objects and fans the event out. No table lock is needed: there is no more DDL to serialise.
   */
  async #purgeTable(msg: QueueMessage, ctx: JobContext): Promise<void> {
    const { tableId } = msg.payload as PurgeTablePayload;
    const ws = msg.workspaceId;
    if (this.storage) {
      await this.storage.removePrefix('table-files', `${ws}/${tableId}/`);
    }
    // (tracing) the table's record keys go with it; the trace links stay (they hold ids only)
    await sql`select private.trace_purge_keys(${ws}::uuid, ${tableId}::uuid)`.execute(ctx.tx);
    await this.events.dispatch(msg, ctx);
  }

  /**
   * Hard-delete path (02 §3 RowsModule): E enqueues this for `on_delete: 'delete'`. Deletes the given rows from the
   * still-live physical table, then dispatches the event so P's `CollabPurge.forRows` runs. `wb_app` (RowWriter's
   * own role) has only `select, insert, update` on a generated table (`ddl-builder.ts`'s `grant` — ordinary row
   * deletes are the `archived_at` soft-delete, never a real `delete`), so this hard delete runs as `wb_ddl` (the
   * table owner), same as `#purgeColumn`'s `alter table`.
   *
   * (Task 13 review fix) Takes the table's SHARED advisory lock first — the same key `RowWriter.write`/`setArchived`
   * take shared (`takeSharedLock`, row-writer.ts) and `#purgeColumn`/a column type-change swap take EXCLUSIVE: a
   * plain `delete` is genuinely not DDL, so Postgres's own row locking is enough against a concurrent `RowWriter`
   * write to the SAME rows, but it does nothing to order this against a concurrent DDL swap (`purge_column`'s
   * `alter table drop column`, or Rev 7 H5's `change_type_backfill` renaming/swapping the physical table) touching
   * the table shape out from under this delete's `select … / delete …`. Taking the shared lock here queues this
   * behind any in-progress exclusive DDL holder and blocks a new one from starting until this delete (and its
   * dispatch) commits, exactly like an ordinary row write. A table already gone (raced to completion by
   * `purge_table`/`purge_column` before this job ran) or an empty `rowIds` list is a no-op delete.
   */
  async #purgeRows(msg: QueueMessage, ctx: JobContext): Promise<void> {
    const { tableId, rowIds } = msg.payload as PurgeRowsPayload;
    const ws = msg.workspaceId;
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${tableId}::text, 0))`.execute(ctx.tx);
    // the stored name, read under the shared lock (no DDL, so no name change, can commit while it is held). The delete runs as
    // `wb_ddl`, which cannot execute the schema-version guard (granted to `wb_app` only): the lock is what guards it.
    const stored = await this.ddl.withRole(ctx.tx, 'wb_app', async () =>
      (
        await sql<{ tbl: string }>`
          select physical_name tbl from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(ctx.tx)
      ).rows[0],
    );
    // read as wb_app: wb_ddl cannot read public.workspaces
    const schema = stored ? await this.ddl.withRole(ctx.tx, 'wb_app', () => WorkspaceSchemas.of(ctx.tx, ws)) : '';
    // SP-CB-01: the vault rows of the sensitive cells go first, in the same transaction as the row delete (read as wb_app)
    if (stored && rowIds.length > 0) {
      const rel = qualifiedName(schema, stored.tbl);
      await this.ddl.withRole(ctx.tx, 'wb_app', async () => {
        const live = (await sql<{ reg: string | null }>`select to_regclass(${rel}) reg`.execute(ctx.tx)).rows[0]?.reg;
        if (live != null) await purgeSensitiveValues(ctx.tx, this.vault, ws, tableId, rel, { rowIds });
      });
    }
    await this.ddl.withRole(ctx.tx, 'wb_ddl', async () => {
      if (!stored || rowIds.length === 0) return; // the table is gone (a purge_table raced ahead) or nothing to delete
      const rel = qualifiedName(schema, stored.tbl);
      const exists = (await sql<{ reg: string | null }>`select to_regclass(${rel}) reg`.execute(ctx.tx)).rows[0]?.reg;
      if (exists != null) {
        await sql`delete from ${sql.raw(rel)} where id = any(${rowIds}::uuid[])`.execute(ctx.tx);
      }
    });
    if (rowIds.length > 0) {
      // (CE-M4) A purged row is gone for good, so its legacy id is free to be imported again (an archived row keeps its claim).
      await sql`delete from public.migration_legacy_ids where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = any(${rowIds}::uuid[])`.execute(ctx.tx);
      await sql`select private.trace_purge_keys(${ws}::uuid, ${tableId}::uuid, ${rowIds}::uuid[])`.execute(ctx.tx);
    }
    await this.events.dispatch(msg, ctx);
  }
}
