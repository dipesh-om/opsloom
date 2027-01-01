import { sql, type Transaction } from 'kysely';
import { scrubSecret } from '../../../common/http/scrub';
import type { DB } from '../../../db/schema.generated';
import { nextRunAt } from '../syncs/schedule';

/**
 * A failed upstream fetch, classified for the page worker (Task 8): `retryable` (429, 5xx, 408, timeouts, connection
 * errors) → the message is retried with backoff and `retryAfterSec` (an upstream `Retry-After`); otherwise (other 4xx,
 * an SSRF block, an oversized or malformed response) the run fails at once. `message` is scrubbed of the connection
 * secret by whoever throws this (`InflowHttp`; a connector that throws its own must scrub too). `code` is a short
 * machine name (`timeout`, `response_too_large`, `blocked`, `invalid_json`, `cross_origin`, ...) or null.
 *
 * Track H throws `new InflowFetchError('oauth_revoked')` (non-retryable by default).
 */
export class InflowFetchError extends Error {
  readonly retryable: boolean;
  readonly status: number | null;
  readonly retryAfterSec: number | null;
  readonly code: string | null;
  /**
   * The start (8192 chars) of a non-2xx response body, for callers that parse a structured error; never logged. It is
   * scrubbed of the connection's auth secrets only; for `auth: 'none'` calls it is the raw provider text: callers that
   * handle secrets (the OAuth token call) must drop it before rethrowing.
   */
  readonly body: string | null;

  constructor(message: string, opts: { retryable?: boolean; status?: number | null; retryAfterSec?: number | null; code?: string | null; body?: string | null } = {}) {
    super(message);
    this.name = 'InflowFetchError';
    this.retryable = opts.retryable ?? false;
    this.status = opts.status ?? null;
    this.retryAfterSec = opts.retryAfterSec ?? null;
    this.code = opts.code ?? null;
    this.body = opts.body ?? null;
  }
}

/** The same error with its message scrubbed of `needles`; `InflowFetchError` keeps its classification. */
export function scrubError(e: unknown, needles: string[]): unknown {
  if (needles.length === 0) return e;
  if (e instanceof InflowFetchError) {
    return new InflowFetchError(scrubSecret(e.message, needles), { retryable: e.retryable, status: e.status, retryAfterSec: e.retryAfterSec, code: e.code });
  }
  if (e instanceof Error) {
    const s = new Error(scrubSecret(e.message, needles));
    s.name = e.name;
    return s;
  }
  return e;
}

/** `inflow_runs.error` is one line of text, not a log: capped. */
const RUN_ERROR_MAX_CHARS = 2000;

const ACTIVE = ['queued', 'running', 'paused'] as const;

/**
 * Marks a live run `failed` with `error` (already scrubbed by the caller; capped here) and makes sure a scheduled sync
 * still has a `next_run_at`. Only a `queued`, `running` or `paused` run changes; returns its workspace id when it did, else
 * null. This is the state change only: workers call `InflowAlerts.failRun`, which adds the `inflow.run.failed` event and the alert.
 */
export async function failRun(tx: Transaction<DB>, runId: string, error: string): Promise<string | null> {
  // the workspace comes from the run row (the transaction's tenant wall already confines the update to its workspace)
  const done = await sql<{ workspace_id: string; sync_id: string }>`
    update public.inflow_runs
       set status = 'failed', finished_at = now(), last_progress_at = now(), error = ${error.slice(0, RUN_ERROR_MAX_CHARS)}
     where id = ${runId}::uuid and status in ('queued', 'running', 'paused')
    returning workspace_id, sync_id`.execute(tx);
  const row = done.rows[0];
  if (!row) return null;
  await dropDryRunKeys(tx, row.workspace_id, runId);
  await ensureNextRun(tx, row.workspace_id, row.sync_id);
  return row.workspace_id;
}

/** (CE-M6) A dry run's scratch keys go when it ends in any way (finished, failed, cancelled, dead-lettered). */
export async function dropDryRunKeys(tx: Transaction<DB>, ws: string, runId: string): Promise<void> {
  await sql`delete from public.inflow_dry_run_keys where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid`.execute(tx);
}

/**
 * A scheduled, enabled sync whose `next_run_at` is null (`enqueue_due_syncs` clears it when it inserts a run) gets its
 * next occurrence after now. A manual sync, a disabled one, or one that already has a `next_run_at` is left alone.
 */
export async function ensureNextRun(tx: Transaction<DB>, ws: string, syncId: string): Promise<void> {
  const s = (
    await sql<{ schedule_cron: string | null }>`
      select schedule_cron from public.inflow_syncs
      where workspace_id = ${ws}::uuid and id = ${syncId}::uuid and enabled and trigger = 'schedule' and next_run_at is null
      for update`.execute(tx)
  ).rows[0];
  if (!s?.schedule_cron) return;
  await sql`
    update public.inflow_syncs set next_run_at = ${nextRunAt(s.schedule_cron, new Date()).toISOString()}::timestamptz
    where workspace_id = ${ws}::uuid and id = ${syncId}::uuid`.execute(tx);
}

const isActiveStatus = (s: string): boolean => (ACTIVE as readonly string[]).includes(s);
