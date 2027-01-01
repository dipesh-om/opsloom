import { Inject, Injectable } from '@nestjs/common';
import type { CellValue, RowDTO, RowOrigin, TableMeta } from '@wb/types';
import { type RowsUpsertedPayload, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import type { DB } from '../../db/schema.generated';

// 02-interfaces.md §3 RowsModule / §7 events: table events on `wb_events`, enqueued inside the write transaction
// (the transactional outbox — `JOBS_PORT`, an A-owned seam over N's real `JobsService.enqueue`, see
// common/jobs/jobs.port.ts). `RowWriter` is the only caller (Task 13).

export type RowEventKind = 'row.created' | 'row.updated' | 'row.archived' | 'row.restored';

export interface RowEventOpts {
  origin: RowOrigin;
  actorId: string | null;
  runId?: string | null;
  syncRunId?: string | null;
  depth: number;
  rootRunId: string | null;
  /** row.updated only: old values of `changedColumns`. */
  previous?: Record<string, CellValue>;
}

@Injectable()
export class RowEvents {
  constructor(@Inject(JOBS_PORT) private readonly jobs: JobsPort) {}

  /**
   * Enqueues one `QueueMessage` on `wb_events` (02 §7): `idempotencyKey` `<kind>:<rowId>:<row.version>`. Skipped
   * when `meta.hasRowSubscribers` is false, EXCEPT `row.created` with origin `ui`/`api` (P's author-follow
   * subscriber is table-agnostic, Rev 7 H8) — every other kind, and every non-ui/api `row.created`, is skipped for a
   * table with no subscribers.
   */
  async publish(tx: Transaction<DB>, meta: TableMeta, row: RowDTO, kind: RowEventKind, changedColumns: string[], opts: RowEventOpts): Promise<void> {
    if (opts.origin === 'migration') throw new Error('The migration origin publishes no row event');
    const alwaysOn = kind === 'row.created' && (opts.origin === 'ui' || opts.origin === 'api');
    if (!meta.hasRowSubscribers && !alwaysOn) return;

    const payload: Record<string, unknown> = {
      tableId: meta.table.id,
      rowId: row.id,
      origin: opts.origin,
      actorId: opts.actorId,
      runId: opts.runId ?? null,
      syncRunId: opts.syncRunId ?? null,
      depth: opts.depth,
      rootRunId: opts.rootRunId,
      changedColumns,
    };
    if (opts.previous !== undefined) payload.previous = opts.previous;

    await this.jobs.enqueue(tx, {
      workspaceId: meta.table.workspaceId,
      kind,
      jobId: uuidv7(),
      idempotencyKey: `${kind}:${row.id}:${row.version}`,
      depth: opts.depth,
      rootRunId: opts.rootRunId,
      payload,
    });
  }

  /**
   * (Rev 7 H8) One `rows.upserted` message for a page of rows (Inflow page, CSV chunk, bulk request), used with
   * `RowWriteOptions.events: 'page'`. Skipped when the table has no subscribers or `rowIds` is empty. Runs in the
   * caller's transaction, so a rolled-back page enqueues nothing. `idempotencyKey`:
   * `rows.upserted:<tableId>:<syncRunId ?? requestId (wb.request_id)>:<first rowId>:<rowIds.length>`.
   *
   * `txAt` (the transaction timestamp) lets D's initiators tie `row_history` and `row.created_at` to this page's own
   * write, so callers must: (a) write the page's rows and call `publishPage` in ONE transaction, (b) publish at most
   * one page per transaction for a given row, (c) not write the same row earlier in that transaction (it merges in).
   */
  async publishPage(
    tx: Transaction<DB>,
    meta: TableMeta,
    rowIds: string[],
    opts: { origin: RowOrigin; actorId: string | null; runId?: string | null; syncRunId?: string | null; depth?: number; rootRunId?: string | null },
  ): Promise<void> {
    if (opts.origin === 'migration') throw new Error('The migration origin publishes no row event');
    if (!meta.hasRowSubscribers || rowIds.length === 0) return;
    // the request id of the caller's transaction (`wb.request_id`, set by DbService.withTenant/withWorker)
    const requestId = (await sql<{ v: string }>`select coalesce(current_setting('wb.request_id', true), '') as v`.execute(tx)).rows[0]?.v ?? '';
    const depth = opts.depth ?? 0;
    const rootRunId = opts.rootRunId ?? null;
    // the transaction's start time as text (keeps microseconds): every row_history entry and every inserted row's created_at of this page's writes carries exactly it
    const txAt = (await sql<{ v: string }>`select transaction_timestamp()::text as v`.execute(tx)).rows[0]?.v;
    const payload: RowsUpsertedPayload = {
      tableId: meta.table.id,
      rowIds,
      origin: opts.origin,
      actorId: opts.actorId,
      runId: opts.runId ?? null,
      syncRunId: opts.syncRunId ?? null,
      depth,
      rootRunId,
      ...(txAt ? { txAt } : {}),
    };
    await this.jobs.enqueue(tx, {
      workspaceId: meta.table.workspaceId,
      kind: 'rows.upserted',
      jobId: uuidv7(),
      idempotencyKey: `rows.upserted:${meta.table.id}:${opts.syncRunId ?? requestId}:${rowIds[0]}:${rowIds.length}`,
      depth,
      rootRunId,
      payload,
    });
  }
}
