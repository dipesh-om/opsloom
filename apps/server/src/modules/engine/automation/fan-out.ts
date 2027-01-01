import { FilterItemListSchema } from '@wb/types';
import { z } from 'zod';
import { renderInputs } from '@wb/forms/logic';

// CE-L3: scheduled fan-out. A schedule invoker whose `config.fanOut` is set does not start one run per tick; the tick's
// `invoke` job pages the rows matching `fanOut` and queues one `invoke` job per row, keyed `fanout:<invoker>:<keyTemplate>`
// so the same period never starts a row twice. Additive: an invoker without `config.fanOut` behaves exactly as before.

export const FAN_OUT_CHUNK_DEFAULT = 200;
export const FAN_OUT_CHUNK_MAX = 500;

const IST_OFFSET_MS = 330 * 60_000;

export const FanOutConfigSchema = z.strictObject({
  tableId: z.string().uuid(),
  filters: FilterItemListSchema.optional(),
  /** Idempotency key template over `{{rowId}}`, `{{row.<column>}}`, `{{date}}`, `{{week}}`, `{{month}}` (the tick's IST period). */
  keyTemplate: z.string().trim().min(1).max(200).refine((t) => /\{\{\s*rowId\s*\}\}/.test(t), { message: 'keyTemplate must contain {{rowId}}: a column value is not unique per row, so rows could be skipped' }),
  chunkSize: z.number().int().min(1).max(FAN_OUT_CHUNK_MAX).default(FAN_OUT_CHUNK_DEFAULT),
  /** Throttle: seconds between one chunk and the next (0 = as fast as the queue runs them). */
  chunkDelaySeconds: z.number().int().min(0).max(3600).default(0),
  /** The row columns copied into each row job's payload. Set by the server at save time from what the mapping references; never trusted from a client. */
  columns: z.array(z.string().min(1)).max(200).optional(),
  /**
   * Set by the server at save time, only when the saver held the manage grant on every table the fan-out names (and overwritten on EVERY save, never trusted from a client):
   * the invoker may then copy and filter on columns a workflow state hides, as its manager could read them anyway. Absent, the runner treats the invoker as a
   * non-manager's: it drops a row's state-hidden columns from the copy and fails a chunk whose filters name one.
   */
  copyHidden: z.literal(true).optional(),
  /**
   * Event-triggered fan-out (`event`, `row_updated`, `inflow_event` invokers): maps a column of `tableId` to a field of the event's payload
   * (`{ hubId: 'hubId' }` keeps the rows whose `hubId` equals the event's `hubId`). Added to `filters` as equality filters.
   */
  fromEvent: z.strictObject({ filterRowsBy: z.record(z.string().min(1), z.string().regex(/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/, 'an event payload path like hubId or row.hubId')).optional() }).optional(),
  /** Data-ready gate: the fan-out waits (the job retries) until this query returns at least `minRows` rows. */
  ready: z.strictObject({ tableId: z.string().uuid(), filters: FilterItemListSchema.optional(), minRows: z.number().int().min(1).max(FAN_OUT_CHUNK_MAX).default(1), waitHours: z.number().int().min(1).max(168).default(24) }).optional(),
});
export type FanOutConfig = z.infer<typeof FanOutConfigSchema>;

/** What a chunk job hands the next one. `config` is the fan-out config as the tick saw it, so editing the invoker mid-run changes nothing already running. */
export const FanOutStateSchema = z.strictObject({
  cursor: z.string().nullable(),
  chunks: z.number().int().min(0),
  queued: z.number().int().min(0),
  existing: z.number().int().min(0),
  rootKey: z.string().min(1),
  config: FanOutConfigSchema,
  /** Data-ready gate: when the first check failed and how many waits followed (own deadline, not the job's attempts). */
  gateSince: z.string().optional(),
  waits: z.number().int().min(0).optional(),
  /** The event that started an event-triggered fan-out (absent for a schedule). */
  eventId: z.string().min(1).optional(),
});
export type FanOutState = z.infer<typeof FanOutStateSchema>;

/**
 * The row columns a saved invoker reads through `row.<col>` (mapping, payload, key template). `'all'` when it copies the whole row
 * (`payload.row` with no column), which a fan-out refuses: each column must be named so access can be checked for it.
 */
export function referencedRowColumns(texts: readonly unknown[]): string[] | 'all' {
  const cols = new Set<string>();
  let all = false;
  const strings: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
  };
  texts.forEach(walk);
  for (const str of strings) {
    // a `$.payload.row.<col>` copy is the whole string; a `{{ ... }}` token holds `payload.row.<col>` or `row.<col>` (key template)
    const exprs = [...(str.startsWith('$.') ? [str.slice(2)] : []), ...[...str.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1])];
    for (const e of exprs) {
      if (/^(?:payload\.)?row$/.test(e)) all = true;
      const m = /^(?:payload\.)?row\.([A-Za-z0-9_]+)/.exec(e);
      if (m) cols.add(m[1]);
    }
  }
  return all ? 'all' : [...cols];
}

/** The tick's date, ISO week and month in IST (the zone schedules run in). */
export function periodParts(scheduledFor: string): { date: string; week: string; month: string } {
  const ist = new Date(new Date(scheduledFor).getTime() + IST_OFFSET_MS);
  const date = ist.toISOString().slice(0, 10);
  // ISO 8601 week: the Thursday of this week decides the year
  const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const wk = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return { date, week: `${d.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`, month: date.slice(0, 7) };
}

export function fanOutKey(cfg: FanOutConfig, invokerId: string, r: { rowId: string; row: Record<string, unknown>; scheduledFor: string; eventId?: string }): string {
  const rendered = renderInputs(cfg.keyTemplate, { rowId: r.rowId, row: r.row, ...(r.eventId ? { eventId: r.eventId } : {}), ...periodParts(r.scheduledFor) });
  return `fanout:${invokerId}:${typeof rendered === 'string' ? rendered : JSON.stringify(rendered)}`;
}

/** Key-template tokens that only mean something for one trigger: the event id for an event, the tick's period for a schedule. */
export const hasEventIdToken = (t: string): boolean => /\{\{\s*eventId\s*\}\}/.test(t);
export const hasPeriodToken = (t: string): boolean => /\{\{\s*(?:date|week|month)\s*\}\}/.test(t);

/** The value at a dotted path of an event payload (`hubId`, `row.hubId`), or undefined. */
export function eventPayloadValue(payload: Record<string, unknown>, path: string): unknown {
  let cur: unknown = payload;
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}
