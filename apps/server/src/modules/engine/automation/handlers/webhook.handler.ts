import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { type FunctionRef, isUuid, PostActionSchema } from '@wb/types';
import type { Transaction } from 'kysely';
import { BlockedRequestError, guardOptionsFromEnv } from '../../../../common/http/ssrf';
import { retryAfterSeconds } from '../../../../common/http/retry-after';
import { performRequest } from '../../../../common/http/transport';
import type { TenantContext } from '../../../../common/request-context';
import { ENV, type Env } from '../../../../config/env';
import type { DB } from '../../../../db/schema.generated';
import { FunctionsService, unwrapResult } from '../../../functions/functions.service';
import { isReconcile, type PerformContext } from '../../../jobs/three-phase';
import { type EngineJobContext, type EnginePrepared, JobFailure, registerEngineHandler, type ThreePhaseHandler } from '../../jobs/engine-job-runner';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { ActionFailure } from './on-failure';
import { failureOf, loadRunFacts, permanent, type RunFacts } from './support';
import { isObject } from '../../../../common/is-object';

// Track D Task 9 (+ the three-phase shape Task 13b asks for): the `webhook` emitter target.
//
// THREE-PHASE from the start. A webhook is external I/O; a single-phase `handle` would hold the job transaction open across
// the call, and `idle_in_transaction_session_timeout` (10 s) equals `performRequest`'s timeout (10 s). So:
//   prepare(tx)  reads the job, the emitter (its `transform` and `retry`) and, for a transform, the run; builds the request
//                (url, headers, hash); refuses a job without a usable url (permanent).
//   perform()    NO transaction open: the optional `transform` (L, context `post_action`) replaces `payload`, then
//                `performRequest` (N: SSRF guard on every resolved address, 10 s, 1 MB cap, same-host redirects) with
//                `Idempotency-Key: <event_id>:webhook` on EVERY attempt (the receiver dedupes), aborted by `ctx.signal`.
//   finish(tx)   records `{status, body}` (body cut to 64 KB) as the job's result; N marks the job done.
// `idempotent` is always true: the receiver gets the key, so an in-flight redelivery re-sends instead of reconciling.
//
// Failures are thrown from `perform` (not returned as `FinishRetry`): a webhook writes nothing per attempt (no ledger row,
// no breaker), so there is nothing for `finish` to commit, and a throw keeps the reason in `jobs.last_error`
// (`FinishRetry` would record only 'finish_retry'). Classification:
//   guard refusal (BlockedRequestError)                          -> permanent  (the URL will not become public by waiting)
//   2xx                                                          -> done
//   408, 425, 429, 5xx, transport error, timeout                 -> retry (Retry-After honoured, the emitter's `retry` policy)
//   any other status (other 4xx, an unfollowed 3xx)              -> permanent
//   transform: function_error (deterministic) -> permanent; function_timeout -> retry. The transform re-runs on every attempt
//   under the same Idempotency-Key, so a body may differ between attempts if a binding reads live data.
//
// on_failure (Task 13b): the emitter's `on_failure` runs once per dead job. A job that dies by a thrown failure (permanent, or
// attempts used up) runs it in `onDead`, N's dead-letter transaction. A `Reconcile` delivery (request changed while in flight)
// runs it in `finish`: the runner then forces the job dead with `runOnFailure: false`, so it is not run twice.

/** The emitter's stored `retry` policy, checked at run time (the column is jsonb: a hand-edited row must not reach the backoff maths). */
const RETRY_POLICY = PostActionSchema.shape.retry.unwrap();

/** `jobs.result.body` limit. */
export const RESULT_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
/** Headers the emitter's config cannot set: the platform owns them. */
const RESERVED = new Set(['host', 'content-length', 'content-type', 'idempotency-key', 'accept-encoding', 'connection', 'transfer-encoding']);

/** Whether a response status is worth another attempt (the receiver may recover), or the job is dead at once. */
export const isRetryableStatus = (status: number): boolean => status === 408 || status === 425 || status === 429 || status >= 500;

/** `text` cut to `RESULT_BODY_BYTES` bytes (UTF-8 aware: never a broken trailing character). */
export function capBody(text: string): { body: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= RESULT_BODY_BYTES) return { body: text, truncated: false };
  let end = RESULT_BODY_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--; // back off a continuation byte
  return { body: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

/** The configured headers as strings, minus the ones the platform owns. */
export function configuredHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (RESERVED.has(k.toLowerCase()) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v).replace(/[\r\n]+/g, ' ');
  }
  return out;
}

interface WebhookRequest {
  ws: string;
  url: string;
  headers: Record<string, string>;
  eventId: string | null;
  runId: string | null;
  payload: unknown;
  idempotencyKey: string;
  transform: FunctionRef | null;
  run: RunFacts | null;
  rowRef: { tableId: string; rowId: string } | null;
}

type WebhookPrepared = EnginePrepared & { request: WebhookRequest };

@Injectable()
export class WebhookHandler implements ThreePhaseHandler, OnModuleInit {
  constructor(
    private readonly functions: FunctionsService,
    private readonly failure: ActionFailure,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit(): void {
    registerEngineHandler('webhook', this);
  }

  async prepare(tx: Transaction<DB>, job: JobRow): Promise<WebhookPrepared> {
    const p = job.payload as { actionId?: unknown; config?: unknown; payload?: unknown; rowRef?: unknown };
    const config = isObject(p.config) ? p.config : {};
    const url = typeof config.url === 'string' ? config.url.trim() : '';
    if (url === '') throw permanent('invalid_config: webhook has no config.url');
    const headers = configuredHeaders(config.headers);

    // the emitter carries what the job's payload does not: its `transform` and its `retry` policy
    const emitter =
      typeof p.actionId === 'string' && isUuid(p.actionId)
        ? await tx.selectFrom('emitters').select(['transform', 'retry']).where('workspace_id', '=', job.workspaceId).where('id', '=', p.actionId).executeTakeFirst()
        : undefined;
    const transform = emitter && isObject(emitter.transform) ? (emitter.transform as unknown as FunctionRef) : null;
    const retryParsed = emitter && isObject(emitter.retry) ? RETRY_POLICY.safeParse(emitter.retry) : null;
    if (retryParsed && !retryParsed.success) throw permanent(`invalid_config: webhook emitter retry policy: ${retryParsed.error.issues.map((i) => `${i.path.join('.') || 'retry'} ${i.message}`).join('; ')}`);
    const retry = retryParsed?.success ? (retryParsed.data as EnginePrepared['retry']) : null;
    const run = transform ? await loadRunFacts(tx, job.workspaceId, job.runId) : null;
    const rowRef = isObject(p.rowRef) && typeof p.rowRef.tableId === 'string' && typeof p.rowRef.rowId === 'string' ? { tableId: p.rowRef.tableId, rowId: p.rowRef.rowId } : null;

    const payload = p.payload ?? {};
    const sortedHeaders = Object.fromEntries(Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : 1)));
    const requestHash = createHash('sha256').update(JSON.stringify({ url, headers: sortedHeaders, eventId: job.eventId, runId: job.runId, payload, transform })).digest('hex');
    return {
      idempotencyKey: job.idempotencyKey,
      requestHash,
      idempotent: true,
      ...(retry ? { retry } : {}),
      request: { ws: job.workspaceId, url, headers, eventId: job.eventId, runId: job.runId, payload, idempotencyKey: job.idempotencyKey, transform, run, rowRef },
    };
  }

  /** NO transaction open. */
  async perform(prepared: WebhookPrepared, ctx: PerformContext): Promise<{ status: number; body: string; truncated?: true }> {
    const r = prepared.request;
    let payload = r.payload;
    if (r.transform) {
      const actor = { kind: 'workflow', userId: null, ...(r.run ? { workflowId: r.run.workflowId } : {}), roles: [], attributes: {} } as TenantContext['actor'];
      try {
        const out = await this.functions.invoke({ workspaceId: r.ws, requestId: ctx.requestId, actor }, r.transform, {
          context: 'post_action',
          input: { payload },
          env: {
            ...(r.rowRef ? { row: r.rowRef } : {}),
            ...(r.run ? { run: { id: r.run.view.id, runNo: r.run.view.runNo, state: r.run.view.state, status: r.run.view.status, context: r.run.view.context } } : {}),
            readAs: 'workflow',
          },
          ...(r.runId ? { runId: r.runId } : {}),
          ...(r.rowRef ? { rowRef: r.rowRef } : {}),
        });
        payload = unwrapResult(out);
      } catch (err) {
        throw failureOf(err);
      }
    }

    const body = JSON.stringify({ event_id: r.eventId, run_id: r.runId, payload });
    let res;
    try {
      res = await performRequest(
        { method: 'POST', url: r.url, headers: { ...r.headers, 'Content-Type': 'application/json', 'Idempotency-Key': r.idempotencyKey }, body },
        { ...guardOptionsFromEnv(this.env), timeoutMs: REQUEST_TIMEOUT_MS, signal: ctx.signal },
      );
    } catch (err) {
      if (err instanceof BlockedRequestError) throw permanent(`webhook refused by the SSRF guard: ${err.message}`);
      if (err instanceof Error) throw new JobFailure(`webhook failed: ${err.message}`);
      throw err;
    }
    if (res.status >= 200 && res.status < 300) {
      const capped = capBody(res.text);
      return { status: res.status, body: capped.body, ...(capped.truncated ? { truncated: true as const } : {}) };
    }
    const message = `webhook answered ${res.status}: ${res.text.slice(0, 200)}`;
    if (isRetryableStatus(res.status)) throw new JobFailure(message, { retryAfterSeconds: retryAfterSeconds(res.headers) ?? undefined });
    throw permanent(message);
  }

  async finish(tx: Transaction<DB>, job: JobRow, performed: unknown, _ctx: EngineJobContext): Promise<Record<string, unknown>> {
    // reconciled (request changed in flight): the runner forces the job dead and skips `onDead`, so on_failure runs here
    if (isReconcile(performed)) {
      await this.failure.apply(tx, job, 'Webhook');
      return { reconciled: true };
    }
    return isObject(performed) ? performed : {};
  }

  /** The job died (permanent failure or attempts used up): the emitter's `on_failure`, in the dead-letter transaction. */
  async onDead(tx: Transaction<DB>, job: JobRow): Promise<void> {
    await this.failure.apply(tx, job, 'Webhook');
  }
}
