import { z } from 'zod';
import { CellValueSchema, RowOriginEnum } from './cells.ts';

export type QueueName = 'wb_jobs' | 'wb_events' | 'wb_dlq' | 'inflow_jobs' | 'inflow_dlq' | 'wb_maintenance' | 'wb_platform';
export const QueueNameEnum = z.enum(['wb_jobs', 'wb_events', 'wb_dlq', 'inflow_jobs', 'inflow_dlq', 'wb_maintenance', 'wb_platform']);

/** (tracing) What a step was caused by: the ledger row (kind + id) that wrote the next step. */
export const CausedBySchema = z.object({ kind: z.string(), id: z.string() });
export type CausedBy = z.infer<typeof CausedBySchema>;

/** (tracing) One trace per user action; `causedBy` is the step that is running (null at the root). */
export const TraceContextSchema = z.object({ traceId: z.guid(), causedBy: CausedBySchema.nullable() });
export type TraceContext = z.infer<typeof TraceContextSchema>;

export const QueueMessageSchema = z.object({
  workspaceId: z.string(),
  kind: z.string(),
  jobId: z.string(),
  idempotencyKey: z.string(),
  depth: z.number(),
  rootRunId: z.string().nullable(),
  payload: z.unknown(),
  /** (tracing) optional so messages queued before the envelope existed still parse. This schema strips unknown keys, so the fields live here. */
  traceId: z.guid().optional(),
  causedBy: CausedBySchema.nullable().optional(),
});
export type QueueMessage = z.infer<typeof QueueMessageSchema>;

/** Payload of row.created / row.updated / row.archived / row.restored on wb_events. */
export const RowEventPayloadSchema = z.object({
  tableId: z.string(),
  rowId: z.string(),
  origin: RowOriginEnum,
  actorId: z.string().nullable(),
  runId: z.string().nullable(),
  syncRunId: z.string().nullable(),
  depth: z.number(),
  rootRunId: z.string().nullable(),
  changedColumns: z.array(z.string()), // keys
  previous: z.record(z.string(), CellValueSchema).optional(), // row.updated: old values of changedColumns
});
export type RowEventPayload = z.infer<typeof RowEventPayloadSchema>;

/** (Rev 7 H8) event rows.upserted: one per Inflow page, CSV chunk or bulk request (A's RowEvents.publishPage). */
export const RowsUpsertedPayloadSchema = z.object({
  tableId: z.string(),
  rowIds: z.array(z.string()),
  origin: RowOriginEnum,
  actorId: z.string().nullable(),
  runId: z.string().nullable(),
  syncRunId: z.string().nullable(),
  depth: z.number(),
  rootRunId: z.string().nullable(),
  /** Optional, additive: the writing transaction's `transaction_timestamp()` as Postgres text (microseconds). Ties the page to its `row_history.created_at` and to the `created_at` of the rows it inserted. */
  txAt: z.string().optional(),
});
export type RowsUpsertedPayload = z.infer<typeof RowsUpsertedPayloadSchema>;

/** Realtime row_changed.op. */
export type RowChangeOp = 'created' | 'updated' | 'archived' | 'restored';
export const RowChangeOpEnum = z.enum(['created', 'updated', 'archived', 'restored']);

/**
 * Realtime broadcast payloads (02 §7; Track N Task 7, `lsn` added Rev 7 H3). Id-only; `RealtimeService`
 * (apps/server/src/modules/realtime) emits them on the socket.io gateway. `lsn` is the committing request's or
 * job's `DbService.lastCommitLsn()` (the WAL position of its last commit), or `null` when the caller has none (e.g.
 * a job delivery that only reads via `withWorker`); a subscriber raises its min-LSN to it (`client.raiseMinLsn`,
 * Task 13h) before refetching. Plain interfaces, not zod schemas: built and consumed only inside our own TypeScript,
 * never parsed from untrusted input.
 */
export interface RunChangedPayload {
  run_id: string;
  lsn: string | null;
}

/** (Rev 7 H3) cookie with the highest commit LSN seen for the workspace; 5 min TTL, path '/', SameSite=Lax. */
export const WB_LSN_COOKIE = (wsId: string): string => `wb_lsn_${wsId}`;

export const realtimeTopics = Object.freeze({
  table: (ws: string, tableId: string): string => `ws:${ws}:table:${tableId}`,
  user: (userId: string): string => `user:${userId}`,
  runs: (ws: string): string => `ws:${ws}:runs`,
  inflow: (ws: string): string => `ws:${ws}:inflow`,
});
