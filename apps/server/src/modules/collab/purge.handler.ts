import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { isUuid, uuidv7, type QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { StorageService } from '../../common/storage/storage.service';
import type { DB } from '../../db/schema.generated';
import { EventBus } from '../jobs/event-bus';
import { quoteIdent, tableRef } from '../tables/ddl/physical';
import { WorkspaceSchemas } from '../tables/workspace-schemas';

/** Row ids per `= any(...)` delete statement. */
const DELETE_CHUNK = 500;
/**
 * Row folders per storage follow-up job. The follow-up runs inside A's `purge_rows` transaction (which holds the table's
 * shared lock) under `idle_in_transaction_session_timeout` (10 s), and each folder costs a couple of Storage requests,
 * so the chunk stays small and `#removeFolders` runs a statement between folders (no long stretch of HTTP with no SQL).
 */
export const STORAGE_CHUNK = 10;
const BUCKET = 'table-files';

/** The collaboration tables keyed by `(workspace_id, table_id, row_id)`, in delete order. */
const ROW_TABLES = ['row_comments', 'row_attachments', 'row_assignees', 'row_followers', 'row_file_uploads', 'notifications'] as const;

/** `<ws>/<table>/<row>/`: the folder A's `tableFilePath` and P's attachment paths put a row's objects in. */
const rowFolder = (ws: string, tableId: string, rowId: string): string => `${ws}/${tableId}/${rowId}/`;

interface PurgeRowsPayload {
  tableId?: unknown;
  rowIds?: unknown;
  /** Set only on P's own storage follow-up message: the row ids whose folders are to be removed. */
  collabRowFolders?: unknown;
}

/**
 * Track P Task 8: collaboration clean-up when rows or a table are hard-deleted (R39).
 *
 * A's `purge_rows` / `purge_table` handlers dispatch through N's `EventBus` after their own work; this class subscribes
 * as `collab.purge` (no edit to A's handlers). Listeners run inside the runner's transaction, so:
 * - the database part (`forRows` / `forTable`) runs in that transaction: every delete filters `workspace_id` AND
 *   `table_id` (row ids are unique only per physical table) and row ids are deleted in chunks;
 * - Storage is NOT touched in the deleting transaction. `forRows` returns the row folders and the listener enqueues,
 *   in the same transaction (visible only after commit), a follow-up `purge_rows` message carrying `collabRowFolders`
 *   with `rowIds: []` (A's handler deletes nothing for it and dispatches again). On that message this listener removes
 *   each whole folder `<ws>/<table>/<row>/` (registered attachments, unregistered uploads, file-column objects) with
 *   `StorageService.removePrefix`. The removal is idempotent (an empty or missing folder is a no-op); a failure makes
 *   the listener throw, and N's EventBus retries that listener alone and dead-letters it after `maxAttempts`.
 *   The follow-up's own transaction holds no collaboration data (only the delivery ledger).
 * - `purge_table`: A's handler already removes the whole `<ws>/<table>/` prefix before it dispatches, so `forTable`
 *   only clears the database rows. A's `purgeTable` deletes `data_tables` synchronously: the collaboration tables'
 *   composite FKs cascade, but `notifications_table_fkey` is `on delete set null (table_id)`, so by the time
 *   `forTable` runs the table's row notifications have `table_id` NULL and `row_id` set (see `forTable`).
 * - A row purged and re-created with the same client-chosen id before the follow-up runs keeps its new objects:
 *   `#removeFolders` skips ids that exist again in the physical table.
 * Redelivery is harmless: deletes are by key, the follow-up key derives from the original message's key.
 */
@Injectable()
export class CollabPurge implements OnModuleInit {
  constructor(
    private readonly bus: EventBus,
    private readonly storage: StorageService,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
  ) {}

  onModuleInit(): void {
    this.bus.subscribe(
      'purge_rows',
      async (msg, ctx) => {
        const p = (msg.payload ?? {}) as PurgeRowsPayload;
        if (typeof p.tableId !== 'string' || !isUuid(p.tableId)) return;
        const tableId = p.tableId.toLowerCase();
        if (p.collabRowFolders !== undefined) {
          await this.#removeFolders(ctx.tx, msg.workspaceId, tableId, p.collabRowFolders);
          return;
        }
        if (!Array.isArray(p.rowIds)) return;
        const rowIds = p.rowIds.filter((r): r is string => typeof r === 'string' && isUuid(r)).map((r) => r.toLowerCase());
        const { objects } = await this.forRows(ctx.tx, msg.workspaceId, tableId, rowIds);
        await this.#enqueueStorage(ctx.tx, msg, tableId, objects);
      },
      { subscriber: 'collab.purge' },
    );
    this.bus.subscribe(
      'purge_table',
      async (msg, ctx) => {
        const tableId = (msg.payload as { tableId?: unknown } | null)?.tableId;
        if (typeof tableId !== 'string' || !isUuid(tableId)) return;
        await this.forTable(ctx.tx, msg.workspaceId, tableId.toLowerCase());
      },
      { subscriber: 'collab.purge' },
    );
  }

  /** Deletes the collaboration rows of `rowIds` in `tableId`; returns their row folders (the Storage prefixes to remove after commit). */
  async forRows(tx: Transaction<DB>, ws: string, tableId: string, rowIds: string[]): Promise<{ objects: string[] }> {
    const ids = [...new Set(rowIds)].filter((r) => isUuid(r));
    for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
      const chunk = ids.slice(i, i + DELETE_CHUNK);
      for (const table of ROW_TABLES) {
        await sql`
          delete from ${sql.table(table)}
          where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = any(${chunk}::uuid[])`.execute(tx);
      }
    }
    return { objects: ids.map((r) => rowFolder(ws, tableId, r)) };
  }

  /**
   * Deletes every collaboration row of the table. Storage: A's `purge_table` already removed `<ws>/<table>/`.
   *
   * Orphan sweep: the table's row notifications were already detached (`table_id` set NULL by
   * `notifications_table_fkey`, `row_id` kept) when `data_tables` was deleted, and once nulled they cannot be told apart
   * from another purged table's. No notification kind is written with a `row_id` and no `table_id` (every row
   * notification comes from `notifyFollowers` / mentions / assignment, all with the table), so
   * `table_id is null and row_id is not null` is an orphan by definition and the workspace-wide sweep is safe (it may
   * also collect a concurrently purged sibling's, which are equally dead).
   */
  async forTable(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    for (const table of ROW_TABLES) {
      await sql`delete from ${sql.table(table)} where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid`.execute(tx);
    }
    await sql`delete from public.notifications where workspace_id = ${ws}::uuid and table_id is null and row_id is not null`.execute(tx);
  }

  /**
   * TODO(collab.purge_files): the clean end state is a P-owned three-phase kind on `wb_maintenance` (list, remove,
   * done, each its own short transaction), which needs N's `queues.ts` ROUTES entry and a 02 §7 line. This carrier
   * (a `purge_rows` message with `collabRowFolders`) stays for now because it is a durable at-least-once outbox with
   * per-listener retry and a DLQ, while an after-commit hook is in-memory and at-most-once.
   */
  async #enqueueStorage(tx: Transaction<DB>, msg: QueueMessage, tableId: string, folders: string[]): Promise<void> {
    for (let i = 0; i < folders.length; i += STORAGE_CHUNK) {
      const rowIds = folders.slice(i, i + STORAGE_CHUNK).map((f) => f.split('/')[2] as string);
      await this.jobs.enqueue(tx, {
        workspaceId: msg.workspaceId,
        kind: 'purge_rows',
        jobId: uuidv7(),
        idempotencyKey: `collab.purge:${msg.idempotencyKey}:${i / STORAGE_CHUNK}`,
        depth: 0,
        rootRunId: null,
        payload: { tableId, rowIds: [], collabRowFolders: rowIds },
      });
    }
  }

  async #removeFolders(tx: Transaction<DB>, ws: string, tableId: string, rowIds: unknown): Promise<void> {
    if (!Array.isArray(rowIds)) return;
    const ids = [...new Set(rowIds.filter((r): r is string => typeof r === 'string' && isUuid(r)).map((r) => r.toLowerCase()))];
    if (ids.length === 0) return;
    // A row purged and re-created with the same client-chosen id owns its folder again: leave it alone. A's handler holds
    // the table's shared lock in this transaction, so the physical table cannot be swapped under the check.
    // The stored name comes from `data_tables`; a missing row (or a physical table already gone) is today's `to_regclass` null.
    const stored = (await sql<{ physical_name: string; schema_version: string | number }>`select physical_name, schema_version from public.data_tables where id = ${tableId}::uuid and workspace_id = ${ws}::uuid`.execute(tx)).rows[0];
    const schema = await WorkspaceSchemas.of(tx, ws);
    const reg = stored ? (await sql<{ reg: string | null }>`select to_regclass(${`${quoteIdent(schema)}.${quoteIdent(stored.physical_name)}`}) reg`.execute(tx)).rows[0]?.reg : null;
    const alive = new Set<string>();
    if (stored && reg != null) {
      // the version was read in this statement's transaction, under the table's shared lock: the guard cannot trip, it only keeps the rule
      const { rel, guard } = tableRef({ id: tableId, schema, physicalName: stored.physical_name, schemaVersion: Number(stored.schema_version) });
      const r = await sql<{ id: string }>`select id from ${rel} where ${guard} and id = any(${ids}::uuid[])`.execute(tx);
      for (const row of r.rows) alive.add(row.id);
    }
    for (const id of ids) {
      if (alive.has(id)) continue;
      await this.storage.removePrefix(BUCKET, rowFolder(ws, tableId, id));
      await sql`select 1`.execute(tx); // keep the transaction from idling through the next folder's HTTP calls
    }
  }
}
