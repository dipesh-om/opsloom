import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { resolvePath } from '@wb/forms/logic';
import { ConnectorJobPayloadSchema, type ExecuteResult, type FunctionRef, isUuid, type PostAction, PostActionSchema, type RowValuesInput } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import { retryAfterSeconds } from '../../../../common/http/retry-after';
import type { Actor, TenantContext } from '../../../../common/request-context';
import type { DB } from '../../../../db/schema.generated';
import { FunctionsService, unwrapResult } from '../../../functions/functions.service';
import { type FinishDead, type FinishRetry, isFinishRetry } from '../../../jobs/finish-retry';
import { isReconcile, type PerformContext } from '../../../jobs/three-phase';
import { RowWriter } from '../../../rows/row-writer';
import { TableCatalog } from '../../../tables/table-catalog';
import { type EngineJobContext, type EnginePrepared, JobFailure, registerEngineHandler, type ThreePhaseHandler } from '../../jobs/engine-job-runner';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { policyRetryIn } from '../../jobs/retry-policy';
import type { CallOutcome, PreparedCall } from '../../../integrations/integrations.service';
import { POST_ACTION_EXECUTOR, type PostActionExecutorPort } from '../post-action-executor.port';
import { ActionFailure } from './on-failure';
import { engineColumnsIn } from './row-target.handler';
import { failureOf, loadRunFacts, permanent, type RunFacts } from './support';
import { isRetryableStatus } from './webhook.handler';
import { selectRowById } from '../../row-sql';
import { isObject } from '../../../../common/is-object';

// Track D Task 13 + 13b: the `connector` post-action (`emitters.target = 'connector'`). Job payload: `ConnectorJobPayload`
// (Task 8's outbox), whose `inputsSnapshot` was rendered at the transition's commit (Rev 7b F7): the request never
// depends on the row or the run as they are when the job runs.
//
// THREE PHASES, each calling O's matching method through `POST_ACTION_EXECUTOR` (02 §3 IntegrationsModule), so no external
// call happens inside a database transaction (Rev 7 H1) and the write-back commits with the job going `done` (`finish`):
//   prepare(tx)  reads the job, the emitter (`retry`, `writeBack`, `transform`) and the run; `prepareCall(tx, ctx, {operation,
//                inputs: inputsSnapshot, context: 'post_action', rowRef, runId, idempotencyKey: job.idempotency_key})` as the
//                workflow's service identity. `requestHash` and `idempotent` (= `IntegrationOperation.idempotent`) come from the
//                `PreparedCall`, which stays in memory. An open breaker makes `prepareCall` throw `CircuitOpenError`, which N
//                retries after the open window without consuming an attempt (passed through unchanged).
//   perform()    NO transaction open: `performCall(call, {signal})`, then for a 2xx response the optional `transform` (L, context
//                `post_action`, input `{payload: inputs, response: {status, body}}`). Returns `{call, outcome, transformed?}`; a
//                transform that fails is a RESULT (`transformFailure`), not a throw, so `finish` still records the call (a throw
//                here would drop the outcome and, for a non-idempotent operation, invite a blind re-send).
//   finish(tx)   `finishCall(tx, ctx, call, outcome)` writes the `integration_calls` row and the breaker record in THIS
//                transaction; what it returns decides (never a throw for an upstream failure):
//                  ok                       `writeBack` (`{status, body}` or the transform's output) into the row (`RowWriter`, origin
//                                           'workflow', `skipAccess: 'engine_mapped'`) and the run context (`lock_version + 1`),
//                                           the `passed` history step; N marks the job `done`;
//                  FinishRetry / retryable  the `failed` step and a recorded retry `policyRetryIn(n, Retry-After, action.retry)`:
//                                           N commits the call row and step, then re-sends after max(that, its backoff);
//                                           at `max_attempts` N dead-letters and `onDead` runs `on_failure`;
//                  unknown, non-idempotent  `FinishDead{reconcile_failed}`: never a blind re-send; the ledger row and step commit,
//                                           the job ends dead and `onDead` runs `on_failure`;
//                  permanent (other 4xx)    `FinishDead{permanent}`: same, no retry.
//                A `Reconcile` (a non-idempotent attempt redelivered in flight, a changed request, a stale in-flight attempt)
//                runs `on_failure` here (the runner then forces `reconcile_failed` and skips `onDead`).
//   onDead       the action's `on_failure` (`ActionFailure`): `action_failed` notifications and the fallback `fire_transition` job.
//
// Retry-After (a 429's or 503's header, `CallOutcome.retryAfterSeconds`) is a floor of the re-send delay. N's `FinishRetry` has no
// `replaceBackoff` (02 defines it only on `RetryLaterError`): a `fixed` policy's `baseSeconds` is therefore a floor too, N adds its
// own full-jitter backoff on top (`max(retryInSeconds, backoffSeconds(n))`). A failure thrown by `prepare`/`perform` (a refusal, a
// transform in `perform`) follows `failureOf`: the input's or configuration's fault is permanent, a limit that lifts is retried.

/** The emitter's stored `retry`, checked at run time (the column is jsonb: a hand-edited row must not reach the backoff maths). */
const RETRY_POLICY = PostActionSchema.shape.retry.unwrap();
const WRITE_BACK = PostActionSchema.shape.writeBack.unwrap();

/** Keys a `run` write-back path may not contain: the run context is a plain object. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface ConnectorRequest {
  ws: string;
  call: PreparedCall;
  operation: string;
  inputs: Record<string, unknown>;
  runId: string;
  rowRef: { tableId: string; rowId: string } | null;
  transform: FunctionRef | null;
  workflowId: string | null;
  run: RunFacts | null;
}
type ConnectorPrepared = EnginePrepared & { request: ConnectorRequest };

/** A transform that failed after the upstream answered 2xx: the call is still recorded by `finish`. */
interface TransformFailure {
  message: string;
  permanent: boolean;
}

/** What `perform` hands `finish`: the prepared call, its outcome and, for a transform, its output or failure. */
interface ConnectorPerformed {
  call: PreparedCall;
  outcome: CallOutcome;
  /** The workflow the call ran as: `finish` records the call before it reads anything else. */
  workflowId?: string | null;
  transformed?: { value: unknown };
  transformFailure?: TransformFailure;
}

export type FinishDecision = 'ok' | 'retry' | 'reconcile' | 'permanent';

/**
 * What `finishCall`'s return means for the job (Rev 7b F2). A `FinishRetry` retries; a failed result follows its `responseClass`
 * (`retryable` retries, `unknown` reconciles: a non-idempotent call whose outcome is not known is never re-sent, `permanent`
 * dies). A failed result without a class (not produced by O's `finishCall`, which always sets one) falls back to the status:
 * none, 408, 425, 429 and 5xx retry, any other status is permanent; but a NON-idempotent call is never blindly re-sent: with no
 * class, no status or a retryable one is an unknown outcome (`reconcile`).
 */
export function decideFinish(res: ExecuteResult | FinishRetry, idempotent = true): FinishDecision {
  if (isFinishRetry(res)) return 'retry';
  if (res.ok) return 'ok';
  switch (res.responseClass) {
    case 'retryable':
      return 'retry';
    case 'unknown':
      return 'reconcile';
    case 'permanent':
      return 'permanent';
    default:
      if (res.status === null || isRetryableStatus(res.status)) return idempotent ? 'retry' : 'reconcile';
      return 'permanent';
  }
}

/** The upstream's Retry-After, in seconds, off a response's headers or an error outcome. */
export function retryAfterOf(outcome: CallOutcome): number | null {
  return outcome.kind === 'response' ? retryAfterSeconds(outcome.result.headers) : outcome.retryAfterSeconds;
}

/** A response body as a transform sees it: parsed JSON, else the text (empty: null). */
export function parseResponseBody(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/**
 * Defence in depth: the job payload is data. Whatever `actionId` and `runId` it names must be the enabled connector emitter of the
 * version THIS job's run is on, and the payload's run must be the job's own; a hand-inserted or stale job is a permanent refusal.
 */
export function assertJobBinding(
  emitter: { versionId: string; target: string; enabled: boolean } | undefined,
  runVersionId: string | null,
  payloadRunId: string,
  jobRunId: string | null,
): void {
  if (payloadRunId !== jobRunId) throw permanent(`bad_request: connector job payload names run ${payloadRunId}, not the job's own run`);
  if (!emitter || runVersionId === null || emitter.versionId !== runVersionId) throw permanent('invalid_config: connector emitter is not part of the run\'s workflow version');
  if (emitter.target !== 'connector') throw permanent(`invalid_config: emitter target is '${emitter.target}', not 'connector'`);
  if (!emitter.enabled) throw permanent('invalid_config: connector emitter is disabled');
}

/** The payload's row must be the run's own row (a write-back never reaches another). */
export function assertRowRef(ref: { tableId: string; rowId: string }, run: { tableId: string | null; rowId: string | null } | null): void {
  if (run === null) throw permanent('not_found: run of the write-back');
  if (run.tableId !== ref.tableId || run.rowId !== ref.rowId) throw permanent('bad_request: connector job payload rowRef is not the run\'s own row');
}

interface EmitterFacts {
  retry: PostAction['retry'];
  writeBack: PostAction['writeBack'];
  transform: FunctionRef | null;
}

const isPerformed = (v: unknown): v is ConnectorPerformed => isObject(v) && isObject(v.call) && isObject(v.outcome);

/** The value a write-back field names in `{status, body}` (or the transform's output): `body.erp_id`, `$.body.erp_id`. */
export function writeBackValue(source: unknown, field: string): unknown {
  return resolvePath(source, field.startsWith('$.') ? field : `$.${field}`);
}

/** `context` with `value` set at the dotted `path` (own keys only; a segment that is not an object is replaced). */
export function setContextPath(context: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.').filter((p) => p !== '');
  if (parts.length === 0 || parts.some((p) => UNSAFE_KEYS.has(p))) throw permanent(`invalid_config: writeBack run path '${path}' is not allowed`);
  const root: Record<string, unknown> = { ...context };
  let cur = root;
  for (const part of parts.slice(0, -1)) {
    const next = Object.prototype.hasOwnProperty.call(cur, part) && isObject(cur[part]) ? { ...(cur[part] as Record<string, unknown>) } : {};
    cur[part] = next;
    cur = next;
  }
  cur[parts[parts.length - 1]] = value;
  return root;
}

/** A failure after the call succeeded upstream retries only when it is transient AND the call may be re-sent (idempotent). */
export function afterCallRetries(err: unknown, idempotent: boolean): boolean {
  const f = failureOf(err);
  return idempotent && f instanceof JobFailure && !f.permanent;
}

@Injectable()
export class ConnectorHandler implements ThreePhaseHandler, OnModuleInit {
  constructor(
    @Inject(POST_ACTION_EXECUTOR) private readonly executor: PostActionExecutorPort,
    private readonly functions: FunctionsService,
    private readonly catalog: TableCatalog,
    private readonly rows: RowWriter,
    private readonly failure: ActionFailure,
  ) {}

  onModuleInit(): void {
    registerEngineHandler('connector', this);
  }

  async prepare(tx: Transaction<DB>, job: JobRow, jobCtx: EngineJobContext): Promise<ConnectorPrepared> {
    const parsed = ConnectorJobPayloadSchema.safeParse(job.payload);
    if (!parsed.success) throw permanent(`invalid_config: connector job payload: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'payload'} ${i.message}`).join('; ')}`);
    const p = parsed.data;
    if (p.operation.trim() === '' || !p.operation.includes('.')) throw permanent(`invalid_config: connector operation '${p.operation}' is not "connector.operation"`);
    const emitter = await this.#emitter(tx, job, p.runId);
    const run = await loadRunFacts(tx, job.workspaceId, job.runId);
    // no run, no workflow identity to call as: the run went with its workspace's workflow
    if (run === null) throw permanent(`not_found: run ${job.runId ?? '(none)'} of connector job`);

    // the request is built from the snapshot alone (Rev 7b F7); `prepareCall` renders nothing from the row or the run
    let call: PreparedCall;
    try {
      call = await this.executor.prepareCall(tx, this.#tenant(job.workspaceId, jobCtx.requestId, run.workflowId), {
        operation: p.operation,
        inputs: p.inputsSnapshot,
        context: 'post_action',
        runId: p.runId,
        ...(p.rowRef ? { rowRef: p.rowRef } : {}),
        idempotencyKey: job.idempotencyKey,
        // O backs a retry off by the delivery number (`finishCall`); `job.attempts` counts the failures so far
        attempt: job.attempts + 1,
      });
    } catch (err) {
      // CircuitOpenError (and any non-PlatformError) goes to N unchanged: it retries after the open window without an attempt
      throw failureOf(err);
    }
    return {
      idempotencyKey: job.idempotencyKey,
      requestHash: call.requestHash,
      idempotent: call.idempotent,
      ...(emitter.retry ? { retry: emitter.retry } : {}),
      request: { ws: job.workspaceId, call, operation: p.operation, inputs: p.inputsSnapshot, runId: p.runId, rowRef: p.rowRef, transform: emitter.transform, workflowId: run.workflowId, run },
    };
  }

  /** NO transaction open. */
  async perform(prepared: ConnectorPrepared, ctx: PerformContext): Promise<ConnectorPerformed> {
    const r = prepared.request;
    const outcome = await this.executor.performCall(r.call, { signal: ctx.signal });
    const done: ConnectorPerformed = { call: r.call, outcome, workflowId: r.workflowId };
    if (r.transform === null || outcome.kind !== 'response' || outcome.result.status < 200 || outcome.result.status >= 300) return done;

    const tenant = this.#tenant(r.ws, ctx.requestId, r.workflowId);
    try {
      const out = await this.functions.invoke(tenant, r.transform, {
        context: 'post_action',
        input: { payload: r.inputs, response: { status: outcome.result.status, body: parseResponseBody(outcome.result.text) } },
        env: {
          ...(r.rowRef ? { row: r.rowRef } : {}),
          ...(r.run ? { run: { id: r.run.view.id, runNo: r.run.view.runNo, state: r.run.view.state, status: r.run.view.status, context: r.run.view.context } } : {}),
          readAs: 'workflow',
        },
        runId: r.runId,
        ...(r.rowRef ? { rowRef: r.rowRef } : {}),
      });
      return { ...done, transformed: { value: unwrapResult(out) } };
    } catch (err) {
      const f = failureOf(err);
      return { ...done, transformFailure: f instanceof JobFailure ? { message: f.message, permanent: f.permanent } : { message: 'transform failed', permanent: false } };
    }
  }

  async finish(tx: Transaction<DB>, job: JobRow, performed: unknown, jobCtx: EngineJobContext): Promise<Record<string, unknown> | FinishRetry | FinishDead> {
    const operation = typeof job.payload.operation === 'string' ? job.payload.operation : 'connector';
    if (isReconcile(performed)) {
      // an unknown outcome that must not be re-sent: the runner forces the job dead and skips `onDead`, so `on_failure` runs here
      await this.#step(tx, job, 'failed', `${operation}: outcome unknown (${performed.reason}), not re-sent`, undefined);
      await this.failure.apply(tx, job, operation);
      return { reconciled: true };
    }
    if (!isPerformed(performed)) throw permanent('connector finish: perform produced no result');
    const { call, outcome } = performed;

    // the `integration_calls` row and the breaker record are written in THIS transaction and commit with whatever is returned;
    // nothing that can throw runs before it, so a call that really went out is always recorded
    let res: ExecuteResult | FinishRetry;
    try {
      res = await this.executor.finishCall(tx, this.#tenant(job.workspaceId, jobCtx.requestId, performed.workflowId ?? null), call, outcome);
    } catch (err) {
      throw failureOf(err);
    }
    const decision = decideFinish(res, call.idempotent);
    const summary = outcome.kind === 'response' ? `HTTP ${outcome.result.status}` : outcome.blocked ? 'refused' : outcome.sent ? 'no answer after sending' : 'no connection'; // fixed text: the upstream body and error can carry anything

    // from here the call is recorded: a failure of what follows ends the job (the call was made), it does not roll the record back
    let emitter: EmitterFacts;
    try {
      emitter = await this.#emitter(tx, job);
    } catch (err) {
      return this.#afterCall(tx, job, `${operation}: ${summary}, then the emitter could not be read`, call.callId, err);
    }

    if (decision === 'ok' && performed.transformFailure) {
      // the upstream call succeeded and is recorded; only the transform failed. An idempotent operation re-sends (same key, the
      // receiver dedupes); a non-idempotent one must not be sent twice (its outcome is known, so it is not `reconcile_failed`).
      const tf = performed.transformFailure;
      await this.#step(tx, job, 'failed', `${operation}: transform failed${tf.permanent || !call.idempotent ? '' : ', will retry'}`, call.callId);
      if (tf.permanent || !call.idempotent) return { reason: 'permanent' } satisfies FinishDead;
      return policyRetryIn(job.attempts + 1, null, emitter.retry);
    }
    if (decision === 'ok') {
      const result = res as ExecuteResult;
      const source = performed.transformed ? performed.transformed.value : { status: result.status, body: result.output };
      // the write-back runs in a savepoint: a refusal (or a failed statement) undoes only its own writes, the ledger row stays
      const sp = 'connector_write_back';
      await sql`savepoint ${sql.id(sp)}`.execute(tx);
      try {
        await this.#writeBack(tx, job, emitter.writeBack, source);
        await sql`release savepoint ${sql.id(sp)}`.execute(tx);
      } catch (err) {
        await sql`rollback to savepoint ${sql.id(sp)}`.execute(tx);
        return this.#afterCall(tx, job, `${operation}: done upstream, but the write-back failed`, call.callId, err, emitter.retry, call.idempotent);
      }
      await this.#step(tx, job, 'passed', `${operation}: done`, call.callId);
      return { status: result.status, callId: call.callId };
    }
    if (decision === 'retry') {
      await this.#step(tx, job, 'failed', `${operation}: ${summary}, will retry`, call.callId);
      const hint = isFinishRetry(res) ? Math.max(res.retryInSeconds, retryAfterOf(outcome) ?? 0) : retryAfterOf(outcome);
      return policyRetryIn(job.attempts + 1, hint, emitter.retry);
    }
    if (decision === 'reconcile') {
      await this.#step(tx, job, 'failed', `${operation}: outcome unknown (${summary}), not re-sent`, call.callId);
      return { reason: 'reconcile_failed' } satisfies FinishDead;
    }
    await this.#step(tx, job, 'failed', `${operation}: ${summary}`, call.callId);
    return { reason: 'permanent' } satisfies FinishDead;
  }

  /**
   * A failure after `finishCall` recorded the call: the step is written and the job ends `permanent` (its `on_failure` runs),
   * or, for a transient error of the write-back, retries; the throw that would roll the ledger row back is never used.
   */
  async #afterCall(tx: Transaction<DB>, job: JobRow, message: string, callId: string, err: unknown, retry: PostAction['retry'] = null, idempotent = false): Promise<FinishDead | FinishRetry> {
    const transient = afterCallRetries(err, idempotent);
    await this.#step(tx, job, 'failed', `${message}${transient ? ', will retry' : ''}`, callId);
    return transient ? policyRetryIn(job.attempts + 1, null, retry) : ({ reason: 'permanent' } satisfies FinishDead);
  }

  /** The dead-letter transaction of N: the action's `on_failure`. */
  async onDead(tx: Transaction<DB>, job: JobRow): Promise<void> {
    await this.failure.apply(tx, job, typeof job.payload.operation === 'string' ? job.payload.operation : 'Connector action');
  }

  // ------------------------------------------------------------------------------------------------ helpers

  #tenant(workspaceId: string, requestId: string, workflowId: string | null): TenantContext {
    return { workspaceId, requestId, actor: this.#actor(workflowId) };
  }

  #actor(workflowId: string | null): Actor {
    return { kind: 'workflow', userId: null, ...(workflowId ? { workflowId } : {}), roles: [], attributes: {} } as Actor;
  }

  /** The emitter's `retry`, `writeBack` and `transform`, each checked; a malformed one is a permanent `invalid_config`. */
  async #emitter(tx: Transaction<DB>, job: JobRow, payloadRunId?: string): Promise<EmitterFacts> {
    const actionId = job.payload.actionId;
    const row =
      typeof actionId === 'string' && isUuid(actionId)
        ? await tx.selectFrom('emitters').select(['retry', 'write_back', 'transform', 'version_id', 'target', 'enabled']).where('workspace_id', '=', job.workspaceId).where('id', '=', actionId).executeTakeFirst()
        : undefined;
    if (!row) throw permanent(`not_found: emitter ${String(actionId)} of connector job`);
    // bound at prepare (before anything is sent); `finish` only re-reads, a flag flipped mid-call must not lose the write-back
    if (payloadRunId !== undefined) {
      const runVersion =
        job.runId === null ? undefined : await tx.selectFrom('workflow_runs').select('version_id').where('workspace_id', '=', job.workspaceId).where('id', '=', job.runId).executeTakeFirst();
      assertJobBinding({ versionId: row.version_id, target: row.target, enabled: row.enabled }, runVersion?.version_id ?? null, payloadRunId, job.runId);
    }
    const retry = isObject(row.retry) ? RETRY_POLICY.safeParse(row.retry) : null;
    if (retry && !retry.success) throw permanent(`invalid_config: connector emitter retry policy: ${retry.error.issues.map((i) => `${i.path.join('.') || 'retry'} ${i.message}`).join('; ')}`);
    const wb = isObject(row.write_back) ? WRITE_BACK.safeParse(row.write_back) : null;
    if (wb && !wb.success) throw permanent(`invalid_config: connector emitter writeBack: ${wb.error.issues.map((i) => `${i.path.join('.') || 'writeBack'} ${i.message}`).join('; ')}`);
    return {
      retry: retry?.success ? retry.data : null,
      writeBack: wb?.success ? wb.data : null,
      transform: isObject(row.transform) ? (row.transform as unknown as FunctionRef) : null,
    };
  }

  /** Row columns and run context from `source` per `writeBack`, in the transaction the job is marked `done` in. */
  async #writeBack(tx: Transaction<DB>, job: JobRow, writeBack: PostAction['writeBack'], source: unknown): Promise<void> {
    if (writeBack === null || Object.keys(writeBack).length === 0) return;
    const columns: Record<string, unknown> = {};
    const context: [string, unknown][] = [];
    for (const [field, target] of Object.entries(writeBack)) {
      const value = writeBackValue(source, field);
      // a field the upstream did not return writes nothing (a `null` would erase what the row holds)
      if (value === undefined) continue;
      if ('column' in target) columns[target.column] = value;
      else context.push([target.run, value]);
    }
    try {
      if (Object.keys(columns).length > 0) await this.#writeRow(tx, job, columns);
      if (context.length > 0) await this.#writeContext(tx, job, context);
    } catch (err) {
      throw failureOf(err);
    }
  }

  async #writeRow(tx: Transaction<DB>, job: JobRow, columns: Record<string, unknown>): Promise<void> {
    const ws = job.workspaceId;
    const parsed = ConnectorJobPayloadSchema.safeParse(job.payload);
    const ref = parsed.success ? parsed.data.rowRef : null;
    if (ref === null) throw permanent('invalid_config: writeBack names a column but the run is not bound to a row');
    const run = await loadRunFacts(tx, ws, job.runId);
    assertRowRef(ref, run);
    const table = await this.catalog.load(tx, ref.tableId, { workspaceId: ws });
    // the status column may only be written by the transition pipeline: a write-back must never move a row between states
    const engine = engineColumnsIn(table, columns);
    if (engine.length > 0) throw new PlatformError('invalid_values', `${engine.map((k) => `'${k}'`).join(', ')}: written only by the workflow (a status column cannot be mapped)`);
    const cur = (await selectRowById<{ version: number }>(table, ref.rowId, { columns: sql`version`, live: true }).execute(tx)).rows[0];
    if (!cur) throw new PlatformError('not_found', `the row ${ref.rowId} of the write-back no longer exists`);
    await this.rows.write(tx, table, ref.rowId, columns as RowValuesInput, 'workflow', this.#actor(run?.workflowId ?? null), {
      runId: job.runId as string,
      skipAccess: 'engine_mapped',
      expectedVersion: cur.version,
      depth: job.depth,
      rootRunId: job.rootRunId,
    });
  }

  async #writeContext(tx: Transaction<DB>, job: JobRow, values: [string, unknown][]): Promise<void> {
    const ws = job.workspaceId;
    const cur = (
      await sql<{ context: unknown }>`
        select context from public.workflow_runs where workspace_id = ${ws}::uuid and id = ${job.runId}::uuid for update`.execute(tx)
    ).rows[0];
    if (!cur) throw new PlatformError('not_found', `run ${job.runId} of the write-back no longer exists`);
    let context: Record<string, unknown> = isObject(cur.context) ? cur.context : {};
    for (const [path, value] of values) context = setContextPath(context, path, value);
    await sql`
      update public.workflow_runs set context = ${JSON.stringify(context)}::jsonb, lock_version = lock_version + 1, updated_at = now()
      where workspace_id = ${ws}::uuid and id = ${job.runId}::uuid`.execute(tx);
  }

  /** One `run_history` `step` per attempt (`post_actions`, `passed|failed`, the ledger call id). */
  async #step(tx: Transaction<DB>, job: JobRow, status: 'passed' | 'failed', message: string, callId: string | undefined): Promise<void> {
    if (job.runId === null) return;
    const steps = [{ stage: 'post_actions', ...(typeof job.payload.operation === 'string' ? { key: job.payload.operation } : {}), status, message, durationMs: 0, ...(callId ? { callId } : {}) }];
    await sql`
      insert into public.run_history (workspace_id, run_id, kind, actor_kind, note, steps)
      values (${job.workspaceId}::uuid, ${job.runId}::uuid, 'step', 'workflow', ${message}, ${JSON.stringify(steps)}::jsonb)`.execute(tx);
  }
}
