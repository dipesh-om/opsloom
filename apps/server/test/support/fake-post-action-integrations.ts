import { createHash, randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../src/common/errors';
import { retryAfterSeconds } from '../../src/common/http/retry-after';
import type { HttpResult } from '../../src/common/http/transport';
import type { TenantContext } from '../../src/common/request-context';
import type { DB } from '../../src/db/schema.generated';
import type { PostActionCall, PostActionExecutorPort } from '../../src/modules/engine/automation/post-action-executor.port';
import type { CallOutcome, PreparedCall } from '../../src/modules/integrations/integrations.service';
import type { PreparedBase } from '../../src/modules/jobs/three-phase';
import type { FinishRetry } from '../../src/modules/jobs/finish-retry';

type ResponseClass = NonNullable<ExecuteResult['responseClass']>;

// A stand-in for O's `IntegrationsService.prepareCall / performCall / finishCall` (02 §3, Rev 7b F2), kept for FAULT INJECTION
// (a crash after perform, a pending upstream) that the real service cannot be made to produce; the real seam is proved by
// engine_connector_real.int-spec.ts. `POST_ACTION_EXECUTOR` is bound to the real service in the app; tests override it. It
// really POSTs to the mock ERP over HTTP with the call's `Idempotency-Key`, classifies the outcome by the frozen
// `classifyResponse` rules, and writes the `integration_calls` row in the CALLER's transaction (so it commits or rolls back
// with the phase driver, as O's does). Test-only: control inputs `erpQuery` (raw query string for the mock) and `timeoutMs` are
// stripped from the body.

export const sha256Canonical = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** 02 §3 `classifyResponse(res | error, sent)`: 429/502/503/504 or refused before send → retryable; timeout/reset after send or 500 → unknown; other 4xx → permanent; 2xx/3xx → null. */
export function classify(outcome: CallOutcome): ResponseClass | null {
  if (outcome.kind === 'error') return outcome.blocked ? 'permanent' : outcome.sent ? 'unknown' : 'retryable';
  const s = outcome.result.status;
  if (s < 400) return null;
  if ([429, 502, 503, 504].includes(s)) return 'retryable';
  if (s >= 500) return 'unknown';
  return 'permanent';
}

interface FakePrepared extends PreparedBase {
  callId: string;
  connectorKey: string;
  operationKey: string;
  operationId: string;
  url: string;
  method: string;
  body: Record<string, unknown>;
  inputs: Record<string, unknown>;
  rowRef?: { tableId: string; rowId: string };
  runId: string;
  idempotencyKey: string;
  timeoutMs: number;
}

export interface FakeCallLog {
  operation: string;
  inputs: Record<string, unknown>;
  idempotencyKey: string;
  runId: string;
  context: string;
  rowRef?: { tableId: string; rowId: string };
}

export class FakePostActionIntegrations implements PostActionExecutorPort {
  /** One entry per prepareCall. */
  readonly prepared: FakeCallLog[] = [];
  /** Set by a test to make the next `prepareCall` throw (a refusal). */
  refuseNext: Error | null = null;
  /** The number of `performCall`s currently waiting on the upstream. */
  inFlight = 0;
  /** Runs while a call is pending upstream (after the request went out, before it answered): tests inspect the database here. */
  onPending: (() => Promise<void>) | null = null;

  constructor(private readonly mocksUrl: string) {}

  reset(): void {
    this.prepared.length = 0;
    this.refuseNext = null;
    this.onPending = null;
  }

  async prepareCall(tx: Transaction<DB>, ctx: TenantContext, call: PostActionCall): Promise<PreparedCall> {
    if (this.refuseNext) {
      const e = this.refuseNext;
      this.refuseNext = null;
      throw e;
    }
    const [connectorKey, operationKey] = call.operation.split('.');
    const op = (
      await sql<{ id: string; method: string; path: string; idempotent: boolean }>`
        select o.id, o.method, o.path, o.idempotent from public.connector_operations o join public.connectors c on c.workspace_id = o.workspace_id and c.id = o.connector_id
        where o.workspace_id = ${ctx.workspaceId}::uuid and c.key = ${connectorKey} and o.key = ${operationKey} order by o.created_at desc limit 1`.execute(tx)
    ).rows[0];
    if (!op) throw new PlatformError('bad_request', `unknown operation ${call.operation}`);
    this.prepared.push({ operation: call.operation, inputs: call.inputs, idempotencyKey: call.idempotencyKey, runId: call.runId, context: call.context, ...(call.rowRef ? { rowRef: call.rowRef } : {}) });
    const { erpQuery, timeoutMs, ...body } = call.inputs;
    const q = typeof erpQuery === 'string' && erpQuery !== '' ? `?${erpQuery}` : '';
    const prepared: FakePrepared = {
      callId: randomUUID(),
      connectorKey,
      operationKey,
      operationId: op.id,
      requestHash: sha256Canonical({ operation: call.operation, inputs: call.inputs }),
      idempotent: op.idempotent,
      url: `${this.mocksUrl}${op.path}${q}`,
      method: op.method,
      body,
      inputs: call.inputs,
      ...(call.rowRef ? { rowRef: call.rowRef } : {}),
      runId: call.runId,
      idempotencyKey: call.idempotencyKey,
      timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : 10_000,
    };
    return prepared as unknown as PreparedCall;
  }

  async performCall(prepared: PreparedCall, opts: { signal?: AbortSignal } = {}): Promise<CallOutcome> {
    const p = prepared as unknown as FakePrepared;
    const started = Date.now();
    this.inFlight += 1;
    const pending = this.onPending?.();
    try {
      const res = await fetch(p.url, {
        method: p.method,
        headers: { 'content-type': 'application/json', 'Idempotency-Key': p.idempotencyKey },
        body: JSON.stringify(p.body),
        signal: AbortSignal.any([AbortSignal.timeout(p.timeoutMs), ...(opts.signal ? [opts.signal] : [])]),
      });
      const text = await res.text();
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      const result: HttpResult = { status: res.status, headers, text, url: p.url };
      return { kind: 'response', result, durationMs: Date.now() - started, retryAfterSeconds: retryAfterSeconds(headers) };
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause?.code;
      // refused before a byte was written: not sent; a timeout or an abort waits for an answer that never came: sent
      const refused = cause === 'ECONNREFUSED';
      return { kind: 'error', error: refused ? 'connection refused' : 'timeout', blocked: false, retryAfterSeconds: null, durationMs: Date.now() - started, sent: !refused };
    } finally {
      this.inFlight -= 1;
      await pending;
    }
  }

  async finishCall(tx: Transaction<DB>, ctx: TenantContext, prepared: PreparedCall, outcome: CallOutcome): Promise<ExecuteResult | FinishRetry> {
    const p = prepared as unknown as FakePrepared;
    const cls = classify(outcome);
    const status = outcome.kind === 'response' ? outcome.result.status : null;
    let output: unknown = null;
    if (outcome.kind === 'response') {
      try {
        output = JSON.parse(outcome.result.text);
      } catch {
        output = outcome.result.text;
      }
    }
    const ok = cls === null;
    const error = ok ? null : outcome.kind === 'response' ? `HTTP ${status}` : outcome.error;
    await sql`
      insert into public.integration_calls (id, workspace_id, operation_id, connector_key, operation_key, table_id, row_id, run_id, context, inputs, ok, status_code, output, error, duration_ms)
      values (${p.callId}::uuid, ${ctx.workspaceId}::uuid, ${p.operationId}::uuid, ${p.connectorKey}, ${p.operationKey}, ${p.rowRef?.tableId ?? null}::uuid, ${p.rowRef?.rowId ?? null}::uuid,
              ${p.runId}::uuid, 'post_action', ${JSON.stringify(p.inputs)}::jsonb, ${ok}, ${status}, ${JSON.stringify(output)}::jsonb, ${error}, ${outcome.durationMs})`.execute(tx);
    const result: ExecuteResult = { call_id: p.callId, ok, status, output, error };
    if (ok) return result;
    const ra = outcome.kind === 'response' ? retryAfterSeconds(outcome.result.headers) : outcome.retryAfterSeconds;
    if (cls === 'retryable' || (cls === 'unknown' && p.idempotent)) return { retryInSeconds: Math.max(ra ?? 0, 1) };
    return { ...result, responseClass: cls as ResponseClass };
  }
}
