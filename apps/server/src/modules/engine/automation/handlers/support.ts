import type { RunStatus } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import type { DB } from '../../../../db/schema.generated';
import { JobFailure } from '../../jobs/engine-job-runner';
import type { RunView } from '../../roots';
import { isObject } from '../../../../common/is-object';

// Track D Task 9: what the webhook, notify and row-target handlers share.

export const permanent = (message: string): JobFailure => new JobFailure(message, { permanent: true });

/**
 * The codes (02 §6) that are the input's or the configuration's fault: retrying the same job cannot succeed, so the job
 * dies at once. Everything else retries, bounded by `max_attempts`: a race or a moving target (`conflict`, `row_changed`,
 * `run_not_running`, `version_conflict`, `schema_changed`, `idempotency_in_progress`), a limit that lifts (`rate_limited`,
 * `quota_exceeded`, `statement_timeout`, `function_timeout`), a 5xx, or anything that is not a `PlatformError`.
 * An explicit list rather than "4xx is permanent": the retryable 4xx family is the larger risk (a dead job is a lost event).
 */
export const PERMANENT_CODES: ReadonlySet<string> = new Set([
  'validation_failed', 'invalid_values', 'invalid_form', 'type_mismatch', 'cannot_start', 'not_found', 'run_exists', 'forbidden', 'row_scope',
  'state_locked', 'invalid_config', 'transition_role', 'transition_condition', 'transition_hub_scope', 'checks_failed',
  // equivalents in the catalog: a malformed request, a column the writer may not set, a value the data refuses
  'bad_request', 'unknown_column', 'hidden_column', 'column_read_only', 'column_hidden', 'system_column', 'status_column', 'invalid_key',
  'invalid_options', 'reference_missing', 'duplicate_key', 'precheck_failed', 'warnings_unconfirmed', 'missing_permission', 'not_assignee',
  'four_eyes', 'system_role', 'payload_too_large', 'unknown_table', 'invalid_definition', 'not_member',
  // (Task 13b) a connector post-action whose input snapshot cannot be rendered: the same every time
  'invalid_inputs',
  // a function that threw or returned a wrong shape fails the same way every time; `function_timeout` stays retryable
  'function_error',
  // (Track R Task 55) a rule that cannot run (missing, bad input, over a limit) fails the same way until someone fixes it
  'rule_error',
]);

/** Failure of a start or a signal as the runner should see it: a `JobFailure` (permanent or not), or the error unchanged (its backoff). */
export function asJobFailure(err: unknown): unknown {
  if (err instanceof JobFailure) return err;
  if (err instanceof PlatformError && (err.status < 500 || err.code === 'pipeline_timeout')) return PERMANENT_CODES.has(err.code) ? permanent(err.message) : new JobFailure(err.message);
  return err;
}

/** `jobs.last_error` limit (N): a longer message is cut by the runner, so keep the code first. */
const cut = (s: string): string => (s.length > 900 ? `${s.slice(0, 900)}...` : s);

/**
 * A `PlatformError` of a write or a read as the runner should see it: `<code>: <message>` (+ the field errors of
 * `invalid_values`), permanent for the codes that are the input's or the configuration's fault (`PERMANENT_CODES`, the
 * same list as `invoke`), retryable otherwise (`version_conflict`, `statement_timeout`, ...), 5xx and anything else
 * unchanged. The code leads the message: `jobs.last_error` is what an operator reads on a dead job.
 */
export function failureOf(err: unknown): unknown {
  if (err instanceof JobFailure) return err;
  // (Task 12c) the pipeline's 20 s deadline is a 504 that a later attempt may well meet: retryable, not the error unchanged
  if (!(err instanceof PlatformError) || (err.status >= 500 && err.code !== 'pipeline_timeout')) return err;
  const errors = isObject(err.details) && isObject(err.details.errors) ? ` ${JSON.stringify(err.details.errors)}` : '';
  const message = cut(`${err.code}: ${err.message}${errors}`);
  return PERMANENT_CODES.has(err.code) || isConnectorOff(err) ? permanent(message) : new JobFailure(message);
}

/**
 * A switched-off connector (SP-CB-02) refuses with `conflict`, which is retryable elsewhere. For a job it is terminal: it must not
 * keep backing off and then fire by itself when someone switches the connector back on; a person re-runs it on purpose.
 */
function isConnectorOff(err: PlatformError): boolean {
  return isObject(err.details) && err.details.reason === 'connector_disabled';
}

export interface RunFacts {
  view: RunView;
  workflowId: string;
  startedBy: string | null;
  tableId: string | null;
  rowId: string | null;
}

/** The run a job belongs to as the templates see it (`run.*`); null for a job without a run or one that is gone. */
export async function loadRunFacts(tx: Transaction<DB>, ws: string, runId: string | null): Promise<RunFacts | null> {
  if (runId === null) return null;
  const r = (
    await sql<{
      id: string; run_no: string; workflow_key: string; workflow_id: string; state: string | null; status: string; context: unknown; depth: number;
      correlation_key: string | null; started_by: string | null; started_by_roles: string[]; parent_run_id: string | null; table_id: string | null; row_id: string | null;
    }>`
      select r.id, r.run_no, w.key as workflow_key, r.workflow_id, s.key as state, r.status, r.context, r.depth, r.correlation_key,
             r.started_by, r.started_by_roles, r.parent_run_id, r.table_id, r.row_id
      from public.workflow_runs r
      join public.workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id
      left join public.states s on s.workspace_id = r.workspace_id and s.id = r.current_state_id
      where r.workspace_id = ${ws}::uuid and r.id = ${runId}::uuid`.execute(tx)
  ).rows[0];
  if (!r) return null;
  return {
    view: {
      id: r.id,
      runNo: Number(r.run_no),
      workflowKey: r.workflow_key,
      state: r.state,
      status: r.status as RunStatus,
      context: isObject(r.context) ? r.context : {},
      depth: r.depth,
      correlationKey: r.correlation_key,
      startedBy: r.started_by,
      startedByRoles: r.started_by_roles,
      parentRunId: r.parent_run_id,
    },
    workflowId: r.workflow_id,
    startedBy: r.started_by,
    tableId: r.table_id,
    rowId: r.row_id,
  };
}
