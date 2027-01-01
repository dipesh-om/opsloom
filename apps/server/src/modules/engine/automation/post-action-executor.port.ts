import type { ExecuteResult } from '@wb/types';
import type { Transaction } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import type { CallOutcome, PreparedCall } from '../../integrations/integrations.service';
import type { FinishRetry } from '../../jobs/finish-retry';

// Task 13b: the three-phase calls of O's `IntegrationsService` (02 §3 IntegrationsModule, Rev 7 H1, Rev 7b F2) as far as the
// `connector` post-action uses them. `EngineModule` binds `POST_ACTION_EXECUTOR` with `useExisting: IntegrationsService`; the
// frozen shapes (`PreparedCall`, `CallOutcome`, `ExecuteResult` with `responseClass`) are O's own exports.

/** `ExecuteCall` of 02 §3, as far as a `post_action` call uses it: `idempotencyKey` is required (the job's, on EVERY attempt). */
export interface PostActionCall {
  /** `"connector.operation"` */
  operation: string;
  /** Rendered at commit (`ConnectorJobPayload.inputsSnapshot`, Rev 7b F7): `prepareCall` never re-renders. */
  inputs: Record<string, unknown>;
  context: 'post_action';
  rowRef?: { tableId: string; rowId: string };
  runId: string;
  idempotencyKey: string;
  /** The job's delivery number (1-based): O backs a retry off by it in `finishCall`. */
  attempt?: number;
}

/**
 * The slice of O's `IntegrationsService` the connector handler calls, as the workflow's service identity
 * (`actor.kind = 'workflow'`, `userId: null`). The handler calls these three, never `execute` and never its own copies.
 * `prepareCall` throws `PlatformError` for a refusal (unknown operation, access, rate limit, bad inputs) and `CircuitOpenError`
 * (`modules/jobs/circuit-open.error.ts`) for an open breaker; `performCall` touches no database and does not throw for an
 * upstream failure (it returns `kind: 'error'`); `finishCall` writes the `integration_calls` row and the breaker record in the
 * caller's transaction and RETURNS `FinishRetry` for retryable / idempotent-unknown outcomes. A failed call's `ExecuteResult`
 * carries `responseClass` (`unknown` = reconcile for a non-idempotent call, `permanent`).
 */
export interface PostActionExecutorPort {
  prepareCall(tx: Transaction<DB>, ctx: TenantContext, call: PostActionCall): Promise<PreparedCall>;
  performCall(prepared: PreparedCall, opts?: { signal?: AbortSignal }): Promise<CallOutcome>;
  finishCall(tx: Transaction<DB>, ctx: TenantContext, prepared: PreparedCall, outcome: CallOutcome): Promise<ExecuteResult | FinishRetry>;
}

export const POST_ACTION_EXECUTOR = Symbol('POST_ACTION_EXECUTOR');
