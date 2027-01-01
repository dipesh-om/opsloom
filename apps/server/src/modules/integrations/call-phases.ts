import { createHash } from 'node:crypto';
import type { IntegrationOperation, ConnectorDTO } from '@wb/types';
import { canonicalJson } from '../../common/canonical-json';
import type { RenderedRequest } from '../../common/http/render';
import type { HttpResult } from '../../common/http/transport';
import type { PreparedBase } from '../jobs/three-phase';
import type { IntegrationCallContext } from './ledger.service';
import type { NativeRun } from './native-operation.port';

// Track O Task 16a (Rev 7 H1; frozen in 02 §3 IntegrationsModule, Rev 7 reconcile): the data the three executor phases
// hand to each other. `IntegrationsService.prepareCall` builds a `PreparedCall`, `performCall` turns it into a
// `CallOutcome` (no database), `finishCall` interprets the outcome and writes the ledger row in the caller's transaction.

/**
 * What `prepareCall` returns. It satisfies N's `PreparedBase {requestHash, idempotent}`.
 *
 * SECURITY: `request` (which carries the secret), `needles` (secret-derived strings) and the two internals below are
 * NON-ENUMERABLE own properties: `JSON.stringify`, spread, `structuredClone`, `Object.keys` and `util.inspect` never see
 * them, so a `PreparedCall` that ends up in a job payload, a log line or a response cannot leak the secret. They live in
 * memory only, for the `prepare` -> `perform` -> `finish` hand-off inside one process; a copy made with a spread is not
 * performable (and that is intended).
 */
export interface PreparedCall extends PreparedBase {
  /** A uuidv7 that becomes `integration_calls.id`. */
  callId: string;
  operationId: string;
  connectorKey: string;
  operationKey: string;
  context: IntegrationCallContext;
  inputs: unknown;
  rowRef?: { tableId: string; rowId: string };
  runId?: string;
  actorId: string | null;
  /** `operation.idempotent || operation.readOnly`. N's `PreparedBase.idempotent`. */
  idempotent: boolean;
  /** The caller's key, sent as `Idempotency-Key` on every attempt and redelivery; never generated or varied here. */
  idempotencyKey: string | null;
  /** `sha256(method \n safeUrl \n scrubbed body)`; never includes the secret. N's `PreparedBase.requestHash`. */
  requestHash: string;
  timeoutMs: number;
  /** 1-based delivery number of this attempt (the job's `attempt`), for the retry backoff in `finishCall`; default 1. */
  attempt: number;
  /** Task 16b: a half-open breaker probe. */
  probe: boolean;
  /** `test: true` calls return the raw exchange. */
  test: boolean;
  /** Why the request could not be built (it is then never sent and logged as blocked); null when `request` exists. */
  renderError: string | null;
  /** MEMORY ONLY. The rendered request, with the secret; null when rendering failed. */
  readonly request: RenderedRequest | null;
  /** MEMORY ONLY. Secret-derived strings the scrubber masks. */
  readonly needles: string[];
  /** MEMORY ONLY (internal). Masks the secret, in every encoding, in anything that is logged or returned. */
  readonly scrub: <T>(value: T) => T;
  /** MEMORY ONLY (internal). The operation and connector as prepareCall read them. */
  readonly resolved: { connector: ConnectorDTO; operation: IntegrationOperation };
  /** MEMORY ONLY (Track H Task 4). Present for a pack connector's native operation (then `request` is null and `renderError` null). */
  readonly native?: NativeRun;
  /** MEMORY ONLY. For an `oauth2_client_credentials` connector: what `performCall` needs to get the bearer token (it holds the client secret). */
  readonly oauth?: OAuthCall;
}

/** The client-credentials parameters of one call, with the client secret. */
export interface OAuthCall {
  connectorId: string;
  tokenUrl: string;
  clientId: string;
  scope?: string;
  secret: string;
}

/**
 * The outcome of the HTTP exchange (`performCall`).
 *
 * SECURITY: it holds UNSCRUBBED upstream text, headers and error messages (an upstream may echo the secret). It must never
 * be logged, persisted or returned as is: `finishCall` scrubs everything that reaches the ledger or a caller.
 *
 * `retryAfterSeconds` is the upstream `Retry-After` (non-2xx responses).
 *
 * `sent` (Rev 7b F2) on an error: the request MAY have been written to the socket. Conservative: false only when it
 * provably never was (refused connection, DNS failure, SSRF block, render error, an abort before the exchange began);
 * an abort or timeout once the exchange began is `true` (N's transport takes no signal, so the request may still complete
 * upstream). `redirected` (response): the final URL differs from the request URL, so an earlier hop was sent; a `retryable`
 * class then becomes `unknown`. `aborted` marks the caller's abort signal firing (before or during the exchange). */
export type CallOutcome =
  | { kind: 'response'; result: HttpResult; durationMs: number; retryAfterSeconds: number | null; redirected?: boolean }
  | { kind: 'error'; error: string; blocked: boolean; sent: boolean; aborted?: boolean; retryAfterSeconds: number | null; durationMs: number };

/** The hash of what would be sent, without the secret: method, the secret-free URL and the body, all scrubbed. */
export function requestHashOf(request: Pick<RenderedRequest, 'method' | 'safeUrl' | 'body'>, scrub: <T>(v: T) => T): string {
  return sha256(scrub(`${request.method}\n${request.safeUrl}\n${request.body ?? ''}`));
}

/** The hash of a native operation's call: its reference and canonical input, scrubbed (key order does not matter). */
export function nativeHashOf(ref: string, input: unknown, scrub: <T>(v: T) => T): string {
  let text: string;
  try {
    text = canonicalJson(input);
  } catch {
    text = '[unserialisable]';
  }
  return sha256(scrub(`native\n${ref}\n${text}`));
}

/** The hash of a request that could not be built (it is never sent). */
export const unsentHashOf = (renderError: string | null): string => sha256(`unsent\n${renderError ?? ''}`);

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

type Hidden = Pick<PreparedCall, 'request' | 'needles' | 'scrub' | 'resolved' | 'native' | 'oauth'>;

/** Builds a `PreparedCall`: the public fields enumerable, the memory-only ones hidden (see `PreparedCall`). */
export function makePrepared(visible: Omit<PreparedCall, keyof Hidden>, hidden: Hidden): PreparedCall {
  const p = { ...visible } as PreparedCall;
  for (const [k, v] of Object.entries(hidden)) {
    if (v === undefined) continue;
    Object.defineProperty(p, k, { value: v, enumerable: false, writable: false, configurable: false });
  }
  return p;
}
