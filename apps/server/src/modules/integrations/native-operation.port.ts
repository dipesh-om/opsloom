import type { ConnectorDTO, ExecuteResult, IntegrationOperation } from '@wb/types';
import type { Transaction } from 'kysely';
import type { HttpResult } from '../../common/http/transport';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import type { FinishRetry } from '../jobs/finish-retry';
import type { AuthorizedBlob } from './authorized-blob';
import type { IntegrationCallContext } from './ledger.service';

// Track H Task 4 (02-interfaces.md §13.3, Rev 9): the native-operation seam in O's executor. A pack connector's operations
// are not described by a request template: each is code (a `NativeOperation`) that may make several HTTP calls. The port
// keeps O's rule that no HTTP happens inside a database transaction: one hook per O phase.
//
//   prepare  -> IntegrationsService.prepareCall  (a transaction: may read or insert rows; `skip` = already done, no HTTP)
//   perform  -> IntegrationsService.performCall  (NO transaction, no database handle at all; HTTP only, through `GuardedTransport`)
//   finish   -> IntegrationsService.finishCall   (a transaction: write the result back)
//
// The executor, not the operation, owns the secret, the pinned base URL, the timeout, the SSRF guard, the circuit
// breaker, the rate limit, the scrubbing and the ledger. An operation never sees the secret.

/** The validated-as-object input of a native operation (the operation checks its own fields). */
export type NativeInput = Record<string, unknown>;

/** What a native hook knows about the call. Nothing in it carries the secret. */
export interface NativeCallContext {
  tenant: TenantContext;
  connector: ConnectorDTO;
  operation: IntegrationOperation;
  /** The pack's provider (`payment_connectors.provider`). */
  provider: string;
  /** The pack's environment (`payment_connectors.environment`). */
  environment: string;
  context: IntegrationCallContext;
  callId: string;
  rowRef?: { tableId: string; rowId: string };
  runId?: string;
  /** The caller's idempotency key (a post_action job's own key); null otherwise. */
  idempotencyKey: string | null;
}

/** One HTTP call of a native operation. `path` is relative to the pinned base URL; it is validated, never a full URL. */
export interface NativeRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Starts with a single `/`; every dynamic segment must already be percent-encoded by the caller. */
  path: string;
  query?: Record<string, string>;
  /** Extra headers (e.g. an idempotency key). Credential headers are refused. */
  headers?: Record<string, string>;
  /** Serialised as JSON. */
  body?: unknown;
  /**
   * File bytes for the vendor, as multipart/form-data (instead of `body`; not together). The operation only NAMES a stored
   * object; the transport reads it (workspace path re-checked, size and MIME bounded) and builds the body, so an operation
   * never holds bytes and the ledger never records them. `Content-Type` is set by the transport, never by the operation.
   * The blob must be an `AuthorizedBlob`: only `authorizeRowFile` (in `prepare`) mints one, and the transport refuses any other.
   */
  multipart?: {
    fields?: Record<string, string>;
    files: { field: string; filename: string; blob: AuthorizedBlob; mimes: readonly string[]; maxBytes: number }[];
  };
}

/**
 * The only way `perform` reaches the network: the pinned base URL (from the environment, never from the connector row),
 * the connector's own authentication, the SSRF guard, the connector timeout and the response size cap. A transport failure
 * rejects (with a message that never carries the secret); a non-2xx answer resolves.
 */
export interface GuardedTransport {
  send(req: NativeRequest): Promise<HttpResult>;
}

/**
 * What `perform` returns: the last exchange, or a synthesised success (e.g. an adopted provider duplicate). `data` is
 * free-form hand-over to `finish` (never persisted by the executor).
 */
export type NativeResult =
  | { kind: 'response'; result: HttpResult; data?: unknown }
  | { kind: 'error'; error: string; blocked?: boolean; sent?: boolean; aborted?: boolean; data?: unknown };

export interface NativeOperation {
  provider: string;
  key: string;
  /**
   * Whether the operation only reads. The CODE declares it and the executor gates write permission on this, never on the
   * `read_only` flag of the seeded DB row (which is descriptive and must agree: the registry refuses a disagreement).
   */
  readOnly: boolean;
  /** DB only, in the caller's transaction. `skip`: the work is already done, no HTTP is made and `finish` is not called. */
  prepare(tx: Transaction<DB>, ctx: NativeCallContext, input: NativeInput): Promise<{ state: unknown; skip?: ExecuteResult }>;
  /** No database handle: `state` and the guarded transport only. May make several calls. */
  perform(state: unknown, http: GuardedTransport): Promise<NativeResult>;
  /**
   * DB only. Its `ExecuteResult` becomes the call's answer and its ledger row (`call_id` is set by the executor).
   *
   * A transient Postgres error (40001, 40P01, 55P03, 57014) must reach the executor UNWRAPPED: let it propagate, and never
   * pass it through `mapPgError` or turn it into a `PlatformError`, because the provider call already happened and the
   * executor recognises those codes on the raw driver error to retry the write-back instead of failing the call for good.
   */
  finish(tx: Transaction<DB>, ctx: NativeCallContext, state: unknown, result: NativeResult): Promise<ExecuteResult | FinishRetry>;
  /** The non-PII subset of the input the ledger may keep (default: none). */
  ledgerInputs?(input: NativeInput): unknown;
}

/** A pack connector's identity, as the resolver reads it inside the call's transaction. */
export interface NativePack {
  provider: string;
  environment: string;
  /** The pinned base URL of the provider for this environment. */
  baseUrl: string;
}

export interface NativeOperationResolver {
  /** Whether a real implementation is bound. An unbound resolver must never let a pack connector run as an ordinary template. */
  isBound(): boolean;
  /** The pack identity of a connector, or null when it is an ordinary connector. */
  packOf(tx: Transaction<DB>, ws: string, connectorId: string): Promise<NativePack | null>;
  /** The native operation of a pack, or null when none is registered. */
  resolve(pack: NativePack, operationKey: string): NativeOperation | null;
}

/**
 * MEMORY ONLY: what `prepareCall` hands to `performCall` / `finishCall` for a native operation (hidden on the PreparedCall).
 * `transport` builds the guarded transport for one perform; it closes over the secret, which no operation ever sees.
 */
export interface NativeRun {
  op: NativeOperation;
  state: unknown;
  skip: ExecuteResult | undefined;
  ctx: NativeCallContext;
  input: NativeInput;
  transport: (io: NativeTransportIo) => GuardedTransport;
}

/**
 * What one perform hands its guarded transport: `record` gets each finished exchange; `inflight` holds the exchanges begun
 * and not yet answered (an abort ledgers them); `signal` stops the next `send` once the caller aborted.
 */
export interface NativeTransportIo {
  record: (e: NativeExchange) => void;
  inflight: Set<{ method: string; path: string; started: number }>;
  signal?: AbortSignal;
}

/** One HTTP exchange of a native perform, for the ledger (one `integration_calls` row each). No bodies, no secrets. */
export interface NativeExchange {
  method: string;
  path: string;
  status: number | null;
  error: string | null;
  durationMs: number;
}

/** DI token: the resolver the executor consults. `IntegrationsModule` provides the (rebindable) binding below. */
export const NATIVE_OPERATION_RESOLVER = Symbol('NATIVE_OPERATION_RESOLVER');

/**
 * How H's `PaymentsModule` supplies the resolver (same shape as `RunReadAccessBinding`): until an implementation `bind`s
 * itself every connector is an ordinary connector. Bound exactly once.
 */
export class NativeOperationBinding implements NativeOperationResolver {
  #impl: NativeOperationResolver | null = null;

  bind(impl: NativeOperationResolver): void {
    if (this.#impl !== null) throw new Error('NATIVE_OPERATION_RESOLVER is already bound: it is bound exactly once');
    this.#impl = impl;
  }

  isBound(): boolean {
    return this.#impl !== null && this.#impl.isBound();
  }

  async packOf(tx: Transaction<DB>, ws: string, connectorId: string): Promise<NativePack | null> {
    return this.#impl ? this.#impl.packOf(tx, ws, connectorId) : null;
  }

  resolve(pack: NativePack, operationKey: string): NativeOperation | null {
    return this.#impl ? this.#impl.resolve(pack, operationKey) : null;
  }
}

/**
 * CE-I3: several resolvers behind the one binding (payments, then the vendor packs). `packOf` asks them in priority order and
 * the first pack found wins; `resolve` asks them in the same order and the first operation found wins (operations are keyed
 * `provider.key`, so two resolvers never both own one). `IntegrationsModule` binds the composite once; a module `add`s its
 * resolver and never binds. Nothing here reads a secret or decides pack-ness: `IntegrationsRepo.isPackConnector` does.
 */
export class CompositeNativeResolver implements NativeOperationResolver {
  readonly #parts: { priority: number; impl: NativeOperationResolver }[] = [];

  /** Lower priority is asked first; equal priorities keep the order they were added in. */
  add(impl: NativeOperationResolver, priority = 0): void {
    if (this.#parts.some((p) => p.impl === impl))
      throw new Error("this native-operation resolver is already added");
    this.#parts.push({ priority, impl });
    this.#parts.sort((a, b) => a.priority - b.priority);
  }

  isBound(): boolean {
    return this.#parts.some((p) => p.impl.isBound());
  }

  async packOf(
    tx: Transaction<DB>,
    ws: string,
    connectorId: string,
  ): Promise<NativePack | null> {
    for (const { impl } of this.#parts) {
      if (!impl.isBound()) continue;
      const pack = await impl.packOf(tx, ws, connectorId);
      if (pack) return pack;
    }
    return null;
  }

  resolve(pack: NativePack, operationKey: string): NativeOperation | null {
    for (const { impl } of this.#parts) {
      if (!impl.isBound()) continue;
      const op = impl.resolve(pack, operationKey);
      if (op) return op;
    }
    return null;
  }
}
