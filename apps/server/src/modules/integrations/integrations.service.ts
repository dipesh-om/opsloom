import { Inject, Injectable, Logger, type OnModuleInit, Optional } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { ConnectorDTO, ExecuteResult, IntegrationOperation } from '@wb/types';
import { uuidv7, validate } from '@wb/types';
import { PlatformError } from '../../common/errors';
import {
  InputError,
  isSuccess,
  mapResponse,
  MAX_INPUT_BYTES,
  parseBody,
  renderRequest,
  type RenderedRequest,
} from '../../common/http/render';
import { ClientCredentialsCache } from '../../common/http/client-credentials';
import { assertMultipartNames, buildMultipart, type MultipartFile } from '../../common/http/multipart';
import { retryDelaySeconds } from '../../common/http/retry-after';
import { capJson, scrubSecret, secretNeedles } from '../../common/http/scrub';
import { BlockedRequestError, guardOptionsFromEnv } from '../../common/http/ssrf';
import { type HttpOptions, type HttpRequest, type HttpResult, MAX_RESPONSE_BYTES, performRequest } from '../../common/http/transport';
import type { TenantContext } from '../../common/request-context';
import { ObjectTooLargeError, StorageService } from '../../common/storage/storage.service';
import { Semaphore } from '../../common/semaphore';
import { assertWorkspaceObject } from '../collab/attachment-path';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { backoffSeconds } from '../jobs/backoff';
import { CircuitOpenError } from '../jobs/circuit-open.error';
import { RetryLaterError } from '../jobs/retry-later.error';
import type { FinishRetry } from '../jobs/finish-retry';
import type { DB } from '../../db/schema.generated';
import { type CallOutcome, makePrepared, nativeHashOf, type OAuthCall, type PreparedCall, requestHashOf, unsentHashOf } from './call-phases';
import { CircuitBreaker, countableOutcome } from './circuit-breaker';
import { classifyResponse, type ResponseClass, sentFromError } from './classify';
import { isAuthorizedBlob } from './authorized-blob';
import { IntegrationsRepo, toConnector } from './integrations.repo';
import { type IntegrationCallContext, type IntegrationCallRecord, LedgerService, type LedgerRow } from './ledger.service';
import { IntegrationsRateLimiter } from './rate-limit';
import { RUN_READ_ACCESS, type RunReadAccess } from './run-access.port';
import { RowView, UUID_RE } from './row-view';
import { makeScrubber, sanitizeForLedger } from './ledger-scrub';
import {
  type GuardedTransport,
  NATIVE_OPERATION_RESOLVER,
  type NativeExchange,
  type NativeOperation,
  type NativeOperationResolver,
  type NativePack,
  type NativeRequest,
  type NativeResult,
  type NativeRun,
  type NativeTransportIo,
} from './native-operation.port';
import { assertPermission } from '../tables/permission';
import { SecretsService } from './secrets.service';
import { clientIdSecretName } from './connectors.service';

export { RUN_READ_ACCESS, type RunReadAccess } from './run-access.port';
export type { IntegrationCallContext, IntegrationCallRecord } from './ledger.service';
export { type CallOutcome, type PreparedCall, requestHashOf } from './call-phases';

/** DI token for the guarded transport (`performRequest`); tests bind a fake. */
export const HTTP_TRANSPORT = Symbol('HTTP_TRANSPORT');
export type HttpTransport = (req: HttpRequest, opts: HttpOptions) => Promise<HttpResult>;

export interface ExecuteCall {
  operation: string;
  inputs: Record<string, unknown>;
  context: IntegrationCallContext;
  rowRef?: { tableId: string; rowId: string };
  runId?: string;
  test?: boolean;
  /** Lower bound 100; effective = min(connector.timeout_ms, timeoutMs). */
  timeoutMs?: number;
  /** pre_call / options: a non-read-only operation is refused with `bad_request`. */
  requireReadOnly?: boolean;
  /** Sent upstream as `Idempotency-Key`. */
  idempotencyKey?: string;
  /**
   * post_action: the job's delivery number (1-based), for the retry backoff in `finishCall`. Default 1. D's `connector`
   * handler MUST pass the job attempt (`ctx.attempt`); without it every retry is backed off as attempt 1 (N's driver still
   * takes the max with its own `backoffSeconds(attempts)`).
   */
  attempt?: number;
  /** `execute` only: aborts the HTTP exchange (D's pre-call deadline); `prepareCall` / `finishCall` ignore it. */
  signal?: AbortSignal;
}

const CONTEXTS: ReadonlySet<string> = new Set(['form_action', 'options', 'verification', 'pre_call', 'post_action', 'test']);
const PROCESS_NOTE = 'The response could not be processed safely and was dropped';
const LEDGER_NOTE = 'The call was made but its full record could not be saved';
const MIN_TIMEOUT_MS = 100;
const LEDGER_OUTPUT_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
class AbortedError extends Error {}
/** The bearer token could not be obtained: the request itself was never written. */
class TokenError extends Error {}
/** What a native `perform` did, carried from `performCall` to `finishCall` by the outcome object (not part of its shape). */
const TRANSIENT_PG = new Set(['40001', '40P01', '55P03', '57014']);
const NATIVE_RUNS = new WeakMap<object, { result: NativeResult | null; exchanges: NativeExchange[] }>();

/** What a native operation says may go to the ledger (never its raw input, which may be personal data); null when nothing or when it throws. */
function safeLedgerInputs(op: NativeOperation, input: Record<string, unknown>): unknown {
  try {
    return op.ledgerInputs?.(input) ?? null;
  } catch {
    return null;
  }
}

/** A native request path: one leading `/`, no empty or dot segments (encoded or not), no query, fragment or authority tricks. */
function assertNativePath(path: string): void {
  if (typeof path !== 'string' || !/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(path) || path.includes('//')) throw new InputError('The request path is invalid');
  for (const seg of path.split('/').slice(1)) {
    let d = seg;
    try {
      d = decodeURIComponent(seg);
    } catch {
      throw new InputError('The request path is invalid');
    }
    if (d === '.' || d === '..' || d.includes('/') || d.includes('\\')) throw new InputError('The request path is invalid');
  }
}
/** Platform bounds on the files of one multipart request, whatever an operation asks for. */
const MULTIPART_MAX_FILES = 4;
const MULTIPART_MAX_FILE_BYTES = 16 * 1024 * 1024;
const MULTIPART_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** At most this many multipart bodies are read and assembled at once on this process. The permit is released when the body is built: a built body (up to the platform bounds) then lives through the vendor call, so the bound is on assembly, not on bodies in flight. */
const MULTIPART_CONCURRENCY = 3;
/** One storage read may take this long; a stalled read frees its permit and fails the call instead of holding it. */
const MULTIPART_READ_TIMEOUT_MS = 20_000;
/** `p`, or a rejection as soon as `signal` aborts (the abandoned read keeps its own bytes bounded by `maxBytes` until it settles). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

/**
 * The executor (spec §2.14.2 steps 3–14) in three public phases (Task 16a, Rev 7 H1): `prepareCall` (access, operation,
 * input validation, rate limit, secret, render; in the caller's transaction), `performCall` (the HTTP exchange only, never
 * the database) and `finishCall` (parse, map, scrub, ledger row; in the caller's transaction). `execute` is their
 * composition in three short transactions, none open during `performCall`; N's runner drives the same methods from D's
 * `connector` post-action handler (`prepare` / `perform` / `finish`).
 */
@Injectable()
export class IntegrationsService implements OnModuleInit {
  readonly #log = new Logger(IntegrationsService.name);
  /** Client-credentials bearer tokens by connector id (in memory; `oauth2_client_credentials` connectors only). */
  readonly #tokens = new ClientCredentialsCache();
  readonly #multipartSlots = new Semaphore(MULTIPART_CONCURRENCY);
  /** Overridable in tests. */
  protected readTimeoutMs = MULTIPART_READ_TIMEOUT_MS;

  constructor(
    private readonly db: DbService,
    private readonly rows: RowView,
    private readonly repo: IntegrationsRepo,
    private readonly secrets: SecretsService,
    private readonly ledger: LedgerService,
    @Inject(ENV) private readonly env: Env,
    @Inject(RUN_READ_ACCESS) private readonly runAccess: RunReadAccess,
    private readonly limiter: IntegrationsRateLimiter,
    @Inject(HTTP_TRANSPORT) private readonly transport: HttpTransport,
    // Optional only so unit tests can build the service without it; IntegrationsModule always provides it.
    @Optional() private readonly breaker?: CircuitBreaker,
    // Track H: pack connectors' native operations (bound by PaymentsModule); absent = every connector is an ordinary one
    @Optional() @Inject(NATIVE_OPERATION_RESOLVER) private readonly natives?: NativeOperationResolver,
    // CE-I4: reads the stored objects a multipart native request names; absent = such a request is refused
    @Optional() private readonly storage?: StorageService,
  ) {}

  /** The breaker is optional in the constructor only for unit tests; in a real module its absence would silently turn gating off. */
  onModuleInit(): void {
    if (!this.breaker) throw new Error('IntegrationsService needs a CircuitBreaker provider');
  }

  /**
   * `prepareCall` tx -> `performCall` (no transaction) -> `finishCall` tx: `withTenant` for users, `withWorker` for service
   * identities. The upstream call already happened when the last transaction runs, so nothing in it may change the answer:
   * a failed finish transaction is tried once more, then the result is returned unrecorded (`call_id: ''`).
   */
  async execute(ctx: TenantContext, call: ExecuteCall): Promise<ExecuteResult> {
    const inTx = <T>(fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> =>
      ctx.actor.kind === 'user' ? this.db.withTenant(ctx, fn) : this.db.withWorker(ctx.workspaceId, ctx.requestId, fn);
    // row/run access opens transactions of its own: done before this one so no request ever holds two connections
    await this.#admit(ctx, call);
    const prepared = await inTx((tx) => this.#build(tx, ctx, call));
    const outcome = await this.performCall(prepared, call.signal ? { signal: call.signal } : {});
    if (prepared.native) return this.#finishNativeInTx(ctx, prepared, outcome, inTx);
    // assembled once, outside the transaction: it is deterministic (a retry could not fix it) and never throws
    const assembled = this.#assemble(ctx, prepared, outcome);
    for (let attempt = 1; ; attempt++) {
      try {
        return await inTx((tx) => this.#writeLedger(tx, ctx, prepared, assembled, outcome));
      } catch (err) {
        this.#log.error(`integration ledger transaction failed (request ${ctx.requestId}, operation ${call.operation}, attempt ${attempt}, ${errName(err)})`);
        if (attempt >= 2) return { ...assembled.result, call_id: '' };
      }
    }
  }

  getCall(ctx: TenantContext, callId: string): Promise<IntegrationCallRecord | null> {
    return this.ledger.getCall(ctx, callId);
  }

  /**
   * SECURITY: `getCall` and `findRecentCall` read the ledger by workspace only. They are for in-process callers (D's
   * pre-call reuse) and must NOT be exposed on an HTTP route without an actor / row-view check of their own.
   *
   * `q.actorId` must be the caller's own identity: a user actor's `userId`, or `null` for a service identity. Any other
   * value answers null. Only successful `pre_call` rows with a real (not truncated, not scrubbed) output are reusable.
   */
  findRecentCall(ctx: TenantContext, q: { operation: string; inputs: unknown; actorId: string | null; maxAgeMinutes: number }): Promise<IntegrationCallRecord | null> {
    const expected = ctx.actor.kind === 'user' ? ctx.actor.userId : null;
    if (q.actorId !== expected) return Promise.resolve(null);
    return this.ledger.findRecent(ctx, q);
  }

  /**
   * Access, operation, input validation, rate limit, secret, render; no HTTP. Runs in the caller's transaction `tx` (the
   * operation and secret reads use it; row access, run access and the rate limiter keep their own short transactions).
   * Every refusal here is thrown and never logged, except a render failure (the request is then logged as blocked and
   * never sent: `request` is null and `renderError` says why).
   *
   * `post_action` calls need an `idempotencyKey` (the job's own key, the same on every attempt and redelivery); it is sent
   * as `Idempotency-Key` and never generated or varied here.
   */
  async prepareCall(tx: Transaction<DB>, ctx: TenantContext, call: ExecuteCall): Promise<PreparedCall> {
    await this.#admit(ctx, call);
    return this.#build(tx, ctx, call);
  }

  /** Call context, post-action key, row access, run access. Row and run access open short transactions of their own. */
  async #admit(ctx: TenantContext, call: ExecuteCall): Promise<void> {
    if (!CONTEXTS.has(call.context)) throw new PlatformError('bad_request', 'Unknown call context');
    if (call.context === 'post_action' && !call.idempotencyKey) throw new PlatformError('bad_request', 'post_action calls need an idempotencyKey');
    // 1. row access, then run access: both 404 (existence of a row or run is never revealed), nothing logged
    if (call.rowRef && !(await this.rows.canView(ctx, call.rowRef.tableId, call.rowRef.rowId))) throw notFound();
    if (call.runId !== undefined && !(UUID_RE.test(call.runId) && (await this.runAccess.canRead(ctx, call.runId)))) throw notFound();
  }

  /** Operation, input validation, rate limit, secret, render, in `tx`. */
  async #build(tx: Transaction<DB>, ctx: TenantContext, call: ExecuteCall): Promise<PreparedCall> {
    // 2. operation by "<connector>.<operation>"
    const resolved = await this.repo.findOperationByRef(tx, ctx.workspaceId, call.operation);
    if (!resolved) throw notFound();
    const { connector, operation: row } = resolved;
    // 2a. SP-CB-02: a switched-off connector runs nothing. Refused here, before the secret, the breaker, the rate limit and the ledger, so
    // nothing is read, sent or recorded (fail closed). The caller gets the same refusal for a form, a test call and a queued job.
    if (!connector.enabled) throw new PlatformError('conflict', 'This connector is turned off', { reason: 'connector_disabled' });
    // 2b. Track H: a pack connector's operation is code, not a template. Pack-ness is decided here (never by the resolver),
    // so an unbound resolver fails CLOSED: a pack connector is never run as an ordinary template. An operation nobody
    // registered code for is not served; its write operations are for managers, a form that binds them, or a service identity.
    let pack: NativePack | null = null;
    let native: NativeOperation | null = null;
    if (await this.repo.isPackConnector(tx, ctx.workspaceId, connector.id)) {
      const notReady = (): PlatformError => new PlatformError('not_ready', 'This payment operation is not available yet');
      if (!this.natives || !this.natives.isBound()) throw notReady();
      pack = await this.natives.packOf(tx, ctx.workspaceId, connector.id);
      native = pack ? this.natives.resolve(pack, row.key) : null;
      if (!pack || !native) throw notReady();
    }
    // a native operation's read-only-ness is what its CODE declares; the seeded row's flag is only descriptive
    const operation = native ? { ...row, readOnly: native.readOnly } : row;
    if (call.requireReadOnly && !operation.readOnly) {
      throw new PlatformError('bad_request', `Operation ${call.operation} is not read-only`);
    }
    if (pack && !operation.readOnly) await this.#admitNativeWrite(tx, ctx);
    const callId = uuidv7();

    // 3. inputs: size, then the typed contract (not logged on failure)
    // a pathologically deep value makes stringify/validate overflow the stack: that is a malformed input (422), not a 500
    const tooDeep = () => new PlatformError('type_mismatch', `Inputs don't match operation ${call.operation} (nested too deeply)`, { boundary: `operation:${call.operation}:input`, issues: [] });
    let inputBytes: number;
    try {
      inputBytes = Buffer.byteLength(JSON.stringify(call.inputs ?? {}), 'utf8');
    } catch (err) {
      if (err instanceof RangeError) throw tooDeep();
      throw err;
    }
    if (inputBytes > MAX_INPUT_BYTES) {
      throw new PlatformError('payload_too_large', `Inputs are larger than ${MAX_INPUT_BYTES / 1024} KB`);
    }
    // a native operation checks its own input in `prepare` (its seeded input list is documentation, not its contract)
    if (!native) {
      let checked: ReturnType<typeof validate>;
      try {
        checked = validate(operation.inputSchema, call.inputs ?? {}, { boundary: `operation:${call.operation}:input` });
      } catch (err) {
        if (err instanceof RangeError) throw tooDeep();
        throw err;
      }
      if (!checked.ok) {
        throw new PlatformError('type_mismatch', `Inputs don't match operation ${call.operation} (${checked.issues.length} issue${checked.issues.length === 1 ? '' : 's'})`, {
          boundary: `operation:${call.operation}:input`,
          issues: checked.issues,
        });
      }
    }

    // 4. rate limit (the atomic limiter); before the secret is read
    try {
      await this.limiter.take(ctx, { id: operation.id, key: call.operation }, tx);
    } catch (err) {
      // a job runner drives post_action: it retries after the window without spending an attempt (like an open breaker);
      // every other context keeps the HTTP `rate_limited`
      if (call.context === 'post_action' && err instanceof PlatformError && err.code === 'rate_limited') {
        const after = (err.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
        throw new RetryLaterError(typeof after === 'number' ? after : 1, `rate_limited: ${call.operation}`, { countsAsAttempt: false });
      }
      throw err;
    }

    // 4b. circuit breaker (Task 16b): service-identity contexts only; refused before the secret is read or anything is rendered
    let probe = false;
    if (this.breaker && (call.context === 'pre_call' || call.context === 'post_action')) {
      const gate = await this.breaker.check(ctx.workspaceId, call.operation, tx); // on tx: no second pool connection
      if (!gate.allowed) {
        if (call.context === 'post_action') throw new CircuitOpenError(gate.retryAfterSeconds, call.operation);
        throw new PlatformError('circuit_open', 'This integration is temporarily unavailable', { operationKey: call.operation, retryAfterSeconds: gate.retryAfterSeconds });
      }
      probe = gate.probe;
    }

    // 5. secret
    const secret = connector.hasSecret ? await this.secrets.value(tx, ctx.workspaceId, connector.id) : null;
    const clientId = await this.#clientIdValue(tx, ctx.workspaceId, connector);
    const basicUsername = connector.authType === 'basic' ? (typeof connector.authConfig.username === 'string' ? connector.authConfig.username : '') : undefined;
    const queryParam = connector.authType === 'api_key_query' ? (typeof connector.authConfig.param === 'string' && connector.authConfig.param ? connector.authConfig.param : 'api_key') : undefined;
    const baseScrub = makeScrubber(secret, { basicUsername, queryParam });
    // an oauth2 connector's bearer token is only known at perform time: performCall adds its needles to this same array
    const needles = secretNeedles(secret, { basicUsername });
    if (clientId !== null) needles.push(...secretNeedles(clientId));
    const scrub = connector.authType === 'oauth2_client_credentials' ? <T>(v: T): T => scrubSecret(baseScrub(v), needles) : baseScrub;

    // 6. render; the URL is the validated path concatenated onto the base origin/path with every input percent-encoded,
    // and its origin must still be the connector's before the request (which carries the secret) can go anywhere
    const timeoutMs = Math.min(connector.timeoutMs, Math.max(MIN_TIMEOUT_MS, Number.isFinite(call.timeoutMs) ? (call.timeoutMs as number) : connector.timeoutMs));
    const visible = {
      callId,
      operationId: operation.id,
      connectorKey: connector.key,
      operationKey: operation.key,
      context: call.context,
      // a native operation's raw inputs may be PII: only what it declares for the ledger is kept on the prepared call
      inputs: native ? safeLedgerInputs(native, (call.inputs ?? {}) as Record<string, unknown>) : (call.inputs ?? {}),
      ...(call.rowRef ? { rowRef: call.rowRef } : {}),
      ...(call.runId !== undefined ? { runId: call.runId } : {}),
      actorId: ctx.actor.kind === 'user' ? ctx.actor.userId : null,
      idempotent: operation.idempotent || operation.readOnly,
      idempotencyKey: call.idempotencyKey ?? null,
      timeoutMs,
      attempt: Number.isInteger(call.attempt) && (call.attempt as number) >= 1 ? (call.attempt as number) : 1,
      probe,
      test: call.test === true,
    };
    if (pack && native) {
      // a pack signs its own requests (applyAuth); an OAuth2 client-credentials pack (OAUTH_PACKS) gets its token in the native transport, any other pack refuses it
      if (connector.authType === 'oauth2_client_credentials' && !OAUTH_PACKS.has(pack.provider)) {
        const renderError = 'A payment connector cannot use OAuth2 client credentials';
        return makePrepared({ ...visible, requestHash: unsentHashOf(renderError), renderError }, { request: null, needles: [], scrub, resolved });
      }
      if (connector.authType !== 'none' && !secret) {
        const renderError = 'The connector has no secret set';
        return makePrepared({ ...visible, requestHash: unsentHashOf(renderError), renderError }, { request: null, needles: [], scrub, resolved });
      }
      const nctx = {
        tenant: ctx, connector, operation, provider: pack.provider, environment: pack.environment, context: call.context, callId,
        ...(call.rowRef ? { rowRef: call.rowRef } : {}), ...(call.runId !== undefined ? { runId: call.runId } : {}), idempotencyKey: call.idempotencyKey ?? null,
      };
      const input = (call.inputs ?? {}) as Record<string, unknown>;
      const got = await native.prepare(tx, nctx, input);
      const run: NativeRun = { op: native, state: got.state, skip: got.skip, ctx: nctx, input, transport: (io) => this.#nativeTransport(pack, connector, secret, clientId, timeoutMs, scrub, io, ctx.workspaceId, needles) };
      return makePrepared(
        { ...visible, requestHash: nativeHashOf(call.operation, input, scrub), renderError: null },
        { request: null, needles, scrub, resolved, native: run },
      );
    }
    let request: RenderedRequest | null = null;
    let renderError: string | null = null;
    let oauth: OAuthCall | undefined;
    try {
      if (connector.authType === 'oauth2_client_credentials') oauth = oauthCallOf(connector, secret, clientId);
      request = renderRequest(connector, operation, call.inputs ?? {}, secret);
      assertSameOrigin(request.url, connector);
      if (call.idempotencyKey) request.headers['Idempotency-Key'] = call.idempotencyKey;
    } catch (err) {
      if (!(err instanceof InputError)) throw new PlatformError('internal', 'Internal error');
      request = null;
      renderError = err.message;
    }
    return makePrepared(
      { ...visible, requestHash: request ? requestHashOf(request, scrub) : unsentHashOf(renderError), renderError },
      { request, needles, scrub, resolved, ...(oauth ? { oauth } : {}) },
    );
  }

  /**
   * The HTTP exchange through the guarded transport, and nothing else: it never touches the database and never throws for a valid PreparedCall (a
   * failure is the outcome). An upstream `Retry-After` on a non-2xx answer lands in `retryAfterSeconds`. `opts.signal`
   * settles it early with an error outcome. The transport takes no signal, so after an abort the request may STILL
   * complete upstream (its late result is dropped); `sent` is true for an abort once the exchange began, so a late completion is never mistaken for "not sent".
   */
  async performCall(prepared: PreparedCall, opts: { signal?: AbortSignal } = {}): Promise<CallOutcome> {
    const started = Date.now();
    const request = prepared.request;
    assertPerformable(prepared);
    if (prepared.native) return this.#performNative(prepared, opts);
    if (!request) {
      return { kind: 'error', error: prepared.renderError ?? 'The request could not be built', blocked: true, sent: false, retryAfterSeconds: null, durationMs: 0 };
    }
    const fail = (err: unknown, extra: { sent?: boolean; aborted?: boolean } = {}): CallOutcome => ({
      kind: 'error',
      error: err instanceof Error ? err.message : String(err),
      blocked: err instanceof InputError || err instanceof BlockedRequestError,
      sent: extra.sent ?? sentFromError(err),
      ...(extra.aborted ? { aborted: true } : {}),
      retryAfterSeconds: null,
      durationMs: Date.now() - started,
    });
    const signal = opts.signal;
    if (signal?.aborted) return fail(new Error('The call was aborted before it was sent'), { sent: false, aborted: true });
    // `written` is false while an oauth2 connector's token is still being fetched: an abort then never cost a request
    let written = false;
    let bearer = '';
    const deadline = started + prepared.timeoutMs; // the token fetch and the data request share one budget
    const exchange = (async (): Promise<HttpResult> => {
      let headers = request.headers;
      if (prepared.oauth) {
        const token = await this.#bearerToken(prepared.oauth, prepared.timeoutMs);
        bearer = token;
        for (const n of secretNeedles(token)) if (!prepared.needles.includes(n)) prepared.needles.push(n); // the same array `prepared.scrub` masks with
        // the token fetch can outlive an abort: nothing is written to the data endpoint after it
        if (signal?.aborted) throw new AbortedError('The call was aborted before it was sent');
        headers = { ...headers, Authorization: `Bearer ${token}` };
      }
      written = true;
      const res = await this.transport(
        { method: request.method, url: request.url, headers, body: request.body },
        { ...guardOptionsFromEnv(this.env), timeoutMs: prepared.oauth ? Math.max(1, deadline - Date.now()) : prepared.timeoutMs, maxRedirects: MAX_REDIRECTS, maxBytes: MAX_RESPONSE_BYTES },
      );
      // a rejected token is never reused: the next call fetches a new one
      if (prepared.oauth && (res.status === 401 || res.status === 403)) this.#tokens.invalidate(prepared.oauth.connectorId, bearer);
      return res;
    })();
    let onAbort: (() => void) | undefined;
    const aborted = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => reject(new AbortedError('The call was aborted'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;
    try {
      const res = await (aborted ? Promise.race([exchange, aborted]) : exchange);
      const failed = res.status < 200 || res.status >= 300;
      return { kind: 'response', result: res, durationMs: Date.now() - started, retryAfterSeconds: failed ? retryDelaySeconds(res.headers) : null, redirected: wasRedirected(request.url, res.url) };
    } catch (err) {
      exchange.catch(() => undefined); // a dropped exchange must not become an unhandled rejection
      // an abort once the exchange began: the request may have been written and may still complete upstream (sent = true)
      if (err instanceof TokenError || (!written && prepared.oauth && !(err instanceof AbortedError))) return fail(err, { sent: false });
      return err instanceof AbortedError ? fail(err, { sent: written, aborted: true }) : fail(err);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /** The value of a client id that links to a named secret (`{secret: NAME}`), or null when the client id is text or the name is not set. */
  async #clientIdValue(tx: Transaction<DB>, ws: string, connector: ConnectorDTO): Promise<string | null> {
    const name = connector.authType === 'oauth2_client_credentials' ? clientIdSecretName(connector.authConfig.clientId) : null;
    return name === null ? null : this.secrets.namedValue(tx, ws, name);
  }

  /** The bearer token for an `oauth2_client_credentials` call: cached per connector, else exchanged through the guarded transport (no redirects: the form carries the client secret). */
  async #bearerToken(o: OAuthCall, timeoutMs: number): Promise<string> {
    try {
      const { token } = await this.#tokens.token(o.connectorId, o, async (req) => {
        const res = await this.transport(
          { method: 'POST', url: req.url, headers: { ...req.headers, Accept: 'application/json' }, body: req.body },
          { ...guardOptionsFromEnv(this.env), timeoutMs, maxRedirects: 0, maxBytes: MAX_RESPONSE_BYTES },
        );
        if (res.status < 200 || res.status >= 300) throw new Error(`The token endpoint answered ${res.status}`);
        return parseBody(res.text, res.headers['content-type'] ?? null);
      });
      return token;
    } catch (err) {
      // a guard refusal stays a refusal (blocked outcome); the rest becomes a token error
      if (err instanceof BlockedRequestError || err instanceof InputError) throw err;
      // the message never carries the client secret or a token: the form is not echoed and an upstream's text is not copied
      throw new TokenError(`Could not get an access token: ${err instanceof Error ? err.message : 'token request failed'}`);
    }
  }

  /**
   * Parse, map, validate, scrub, write the ledger row, answer. The row is written in the caller's transaction `tx` (it
   * commits or rolls back with it) under `prepared.callId`.
   *
   * The upstream call already happened, so a ledger failure never changes the outcome: the insert runs in a savepoint
   * (`LedgerService.log`), so a failed insert is undone on its own and this transaction stays usable; it is retried once
   * with a minimal row (no output, inputs or foreign keys), then given up with a server-side log that carries no values.
   * A returned `call_id` of '' means "not recorded": it is not a valid id and callers must not treat it as one.
   */
  async finishCall(tx: Transaction<DB>, ctx: TenantContext, prepared: PreparedCall, outcome: CallOutcome): Promise<ExecuteResult | FinishRetry> {
    assertPerformable(prepared);
    if (prepared.native) return this.#finishNative(tx, ctx, prepared, outcome);
    const result = await this.#writeLedger(tx, ctx, prepared, this.#assemble(ctx, prepared, outcome), outcome);
    // Rev 7b F2: for a post_action the ledger row and breaker record above are committed by the driver when we return a
    // FinishRetry; a throw would roll them back. Other contexts (and every non-retry outcome) answer with the ExecuteResult,
    // which carries `responseClass` on a failure: `unknown` on a non-idempotent op is D's reconcile path, `permanent` fails the job.
    if (prepared.context !== 'post_action' || result.ok) return result;
    const cls = result.responseClass;
    if (cls === 'retryable' || (cls === 'unknown' && prepared.idempotent)) {
      return { retryInSeconds: Math.max(backoffSeconds(prepared.attempt), outcome.retryAfterSeconds ?? 0) };
    }
    return result;
  }

  async #writeLedger(tx: Transaction<DB>, ctx: TenantContext, prepared: PreparedCall, assembled: { result: ExecuteResult; row: LedgerRow }, outcome: CallOutcome): Promise<ExecuteResult> {
    const { id: call_id, fresh } = await this.#record(tx, ctx, prepared, assembled.row);
    // Task 16b: the breaker learns from every countable outcome, in this transaction (it commits or rolls back with the ledger
    // row). Not when the ledger row already existed (a repeated finish or an ambiguous-commit retry must not count twice).
    const countable = countableOutcome(outcome);
    const key = `${prepared.connectorKey}.${prepared.operationKey}`;
    // a test call (`test: true`, also `wb verify`) never counts: a failing test of an operation must not open the breaker production calls go through
    if (this.breaker && fresh && !prepared.test) {
      const learn = countable !== null ? this.breaker.record(ctx.workspaceId, key, countable, tx) : prepared.probe ? this.breaker.release(ctx.workspaceId, key, tx) : Promise.resolve();
      await learn.catch(() => undefined); // never changes the answer; the savepoint keeps tx usable
    }
    return { ...assembled.result, call_id };
  }

  /** The ledger row must never hold unscrubbed data: the scrubbed fields are built here, and a failure drops the data, keeps the fact. */
  #assemble(ctx: TenantContext, p: PreparedCall, outcome: CallOutcome): { result: ExecuteResult; row: LedgerRow } {
    const assembled = this.#assembleOnly(ctx, p, outcome);
    if (!assembled.result.ok) assembled.result.responseClass = classOfOutcome(outcome);
    return assembled;
  }

  #assembleOnly(ctx: TenantContext, p: PreparedCall, outcome: CallOutcome): { result: ExecuteResult; row: LedgerRow } {
    try {
      return this.#assembleUnsafe(ctx, p, outcome);
    } catch (err) {
      // e.g. a RangeError on a hostile deep response: the call was made, so answer with a safe failure that carries no data
      this.#log.error(`integration response processing failed (request ${ctx.requestId}, operation ${p.connectorKey}.${p.operationKey}, ${errName(err)})`);
      const { operation, connector } = p.resolved;
      return {
        result: { call_id: p.callId, ok: false, status: null, output: null, error: PROCESS_NOTE },
        row: {
          id: p.callId, operation_id: operation.id, connector_key: connector.key, operation_key: operation.key, table_id: p.rowRef?.tableId ?? null,
          row_id: p.rowRef?.rowId ?? null, run_id: p.runId ?? null, context: p.context, inputs: null, ok: false, status_code: null, output: null,
          error: PROCESS_NOTE, duration_ms: outcome.durationMs,
        },
      };
    }
  }

  #assembleUnsafe(ctx: TenantContext, p: PreparedCall, outcome: CallOutcome): { result: ExecuteResult; row: LedgerRow } {
    const { connector, operation } = p.resolved;
    const durationMs = outcome.durationMs;
    const operationRef = `${p.connectorKey}.${p.operationKey}`;
    let ok = false;
    let status: number | null = null;
    let output: unknown = null;
    let error: string | null = null;
    let body: unknown = null;
    let rawHeaders: Record<string, string> = {};
    const res = outcome.kind === 'response' ? outcome.result : null;

    if (res) {
      status = res.status;
      rawHeaders = res.headers;
      body = parseBody(res.text, res.headers['content-type'] ?? null);
      const verdict = interpret(operation, res.status, body);
      ok = verdict.ok;
      output = verdict.output;
      error = verdict.error;
    } else if (outcome.kind === 'error') {
      error = outcome.error;
    }

    const clean = p.scrub;
    const base = {
      id: p.callId,
      operation_id: operation.id,
      connector_key: connector.key,
      operation_key: operation.key,
      table_id: p.rowRef?.tableId ?? null,
      row_id: p.rowRef?.rowId ?? null,
      run_id: p.runId ?? null,
      context: p.context,
      duration_ms: durationMs,
    };
    let cleanOutput: unknown;
    let cleanError: string | null;
    let row: LedgerRow;
    try {
      cleanOutput = clean(output);
      cleanError = error === null ? null : clean(error);
      row = {
        ...base,
        inputs: sanitizeForLedger(clean(p.inputs ?? {})),
        ok,
        status_code: status,
        output: capJson(sanitizeForLedger(cleanOutput), LEDGER_OUTPUT_BYTES),
        error: cleanError === null ? null : sanitizeForLedger(cleanError),
      };
    } catch (err) {
      this.#log.error(`integration response cleaning failed (request ${ctx.requestId}, operation ${operationRef}, ${errName(err)})`);
      // Never crash after the call was made and never let unscrubbed data through: drop the data, keep the fact.
      ok = false;
      cleanOutput = null;
      cleanError = PROCESS_NOTE;
      body = null;
      row = { ...base, inputs: null, ok, status_code: status, output: null, error: cleanError };
    }
    const result: ExecuteResult = { call_id: p.callId, ok, status, output: cleanOutput, error: cleanError };
    if (p.test) {
      try {
        result.raw = {
          url: clean(res?.url ?? p.request?.safeUrl ?? connector.baseUrl),
          headers: clean(rawHeaders),
          body: clean(body),
          duration_ms: durationMs,
        };
      } catch (err) {
        this.#log.error(`integration raw cleaning failed (request ${ctx.requestId}, operation ${operationRef}, ${errName(err)})`);
        result.raw = { url: connector.baseUrl, headers: {}, body: null, duration_ms: durationMs };
      }
    }
    return { result, row };
  }


  /**
   * Track H Task 6: guarded HTTP for a pack connector's own REST endpoints (Cashfree terminal import and sync). They are
   * not pack operations, so they never go through `execute`. The phase split is the executor's: the connector, its pack
   * and its secret are read in one short transaction, then `run` makes its requests through the guarded transport (pinned
   * base URL, auth, SSRF guard, timeout, size cap) with NO transaction open. `run` must not touch the database. There is
   * no breaker or ledger row: these are manager-only, user-initiated calls. The caller has checked `manage_integrations`.
   * A transport failure rejects with the transport's own error (the caller turns it into a message without the text).
   */
  async withPackTransport<T>(
    ctx: TenantContext,
    connectorId: string,
    run: (http: GuardedTransport, pack: NativePack) => Promise<T>,
    opts: { authorize: (tx: Transaction<DB>) => Promise<void>; signal?: AbortSignal; record?: NativeTransportIo['record'] },
  ): Promise<T> {
    const prepared = await this.db.withTenant(ctx, async (tx) => {
      // the caller's permission check comes first: a person who may not manage integrations learns nothing about the connector
      await opts.authorize(tx);
      if (!UUID_RE.test(connectorId)) throw notFound();
      const row = await this.repo.findConnector(tx, ctx.workspaceId, connectorId);
      if (!row || !(await this.repo.isPackConnector(tx, ctx.workspaceId, connectorId))) throw notFound();
      if (!this.natives || !this.natives.isBound()) throw new PlatformError('not_ready', 'This payment operation is not available yet');
      const pack = await this.natives.packOf(tx, ctx.workspaceId, connectorId);
      if (!pack) throw notFound();
      const connector = toConnector(row);
      const secret = connector.hasSecret ? await this.secrets.value(tx, ctx.workspaceId, connectorId) : null;
      if (connector.authType !== 'none' && !secret) throw new PlatformError('invalid_config', 'The connector has no secret set');
      return { pack, connector, secret, clientId: await this.#clientIdValue(tx, ctx.workspaceId, connector) };
    });
    const { pack, connector, secret, clientId } = prepared;
    const basicUsername = connector.authType === 'basic' ? (typeof connector.authConfig.username === 'string' ? connector.authConfig.username : '') : undefined;
    const baseScrub = makeScrubber(secret, { basicUsername });
    // an OAuth2 pack's bearer token joins these needles once it is fetched (as in prepareCall)
    const needles = secretNeedles(secret, { basicUsername });
    if (clientId !== null) needles.push(...secretNeedles(clientId));
    const scrub = connector.authType === 'oauth2_client_credentials' ? <T>(v: T): T => scrubSecret(baseScrub(v), needles) : baseScrub;
    const transport = this.#nativeTransport(pack, connector, secret, clientId, connector.timeoutMs, scrub, { record: opts.record ?? (() => undefined), inflight: new Set(), signal: opts.signal }, ctx.workspaceId, needles);
    return run(transport, pack);
  }

  // ---- Track H Task 4: native operations (pack connectors) -------------------------------------------------------

  /** Write operations of a pack: a service identity or `manage_integrations`; else 403. */
  async #admitNativeWrite(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
    if (ctx.actor.kind !== 'user') return;
    await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
  }

  /**
   * The only network access of a native operation. The base URL is the pack's (from the environment), never the
   * connector row's; the path is validated; authentication comes from the connector exactly as for a template.
   */
  #nativeTransport(
    pack: NativePack,
    connector: ConnectorDTO,
    secret: string | null,
    clientId: string | null,
    timeoutMs: number,
    scrub: <T>(v: T) => T,
    io: NativeTransportIo,
    workspaceId: string,
    needles: string[] = [],
  ): GuardedTransport {
    const { record } = io;
    // a client-credentials pack (Uber) gets its token from the PINNED base, never from the connector row's tokenUrl
    const oauth = connector.authType === 'oauth2_client_credentials' && OAUTH_PACKS.has(pack.provider) ? oauthCallOf({ ...connector, authConfig: { ...connector.authConfig, tokenUrl: `${pack.baseUrl.replace(/\/+$/, '')}/oauth/token` } }, secret, clientId) : undefined;
    const authHeader = connector.authType === 'api_key_header' && typeof connector.authConfig.header === 'string' ? connector.authConfig.header.toLowerCase() : null;
    const forbidden = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'host', 'content-length']);
    // Cashfree's API version is configuration (CASHFREE_API_VERSION), read at call time like the base URL and never stored
    const pinned: Record<string, string> = pack.provider === 'cashfree' ? { 'x-api-version': this.env.CASHFREE_API_VERSION } : {};
    for (const k of Object.keys(pinned)) forbidden.add(k);
    return {
      send: async (req: NativeRequest) => {
        const started = Date.now();
        // an abort stops the operation before its NEXT call (a call already in flight cannot be recalled: see #performNative)
        if (io.signal?.aborted) throw new AbortedError('The call was aborted before it was sent');
        const flight = { method: req.method, path: req.path, started };
        io.inflight.add(flight);
        const note = (status: number | null, error: string | null) => (io.inflight.delete(flight), record({ method: req.method, path: scrub(req.path), status, error: error === null ? null : scrub(error), durationMs: Date.now() - started }));
        try {
          assertNativePath(req.path);
          // auth and default headers come from the ordinary renderer, over a template with no path of its own
          const base = renderRequest({ ...connector, baseUrl: pack.baseUrl }, { method: req.method, path: '', query: {}, headers: {}, body: null }, {}, secret);
          const url = new URL(base.url);
          url.pathname = `${url.pathname.replace(/\/+$/, '')}${req.path}`;
          for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, String(v));
          // a pinned header (Cashfree's x-api-version) replaces whatever the base headers carry under ANY casing: two spellings would both go out
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(base.headers)) if (!(k.toLowerCase() in pinned)) headers[k] = v;
          Object.assign(headers, pinned);
          for (const [k, v] of Object.entries(req.headers ?? {})) {
            const lower = k.toLowerCase();
            if (forbidden.has(lower) || lower === authHeader || Object.keys(connector.defaultHeaders).some((d) => d.toLowerCase() === lower)) throw new InputError(`Header ${k} may not be set by an operation`);
            if (/[\r\n]/.test(k + v)) throw new InputError('Header values may not contain line breaks');
            headers[k] = v;
          }
          if (url.origin !== new URL(pack.baseUrl).origin) throw new InputError("The path leaves the connector's host");
          let body: string | Uint8Array | null = null;
          if (req.multipart) {
            if (req.body !== undefined) throw new InputError('A request has a body or files, not both');
            if (req.method === 'GET') throw new InputError('A GET request cannot carry files');
            if (Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) throw new InputError('Header content-type may not be set by an operation');
            const built = await this.#multipartBody(req.multipart, workspaceId, io.signal);
            body = built.body;
            headers['Content-Type'] = built.contentType;
          } else if (req.body !== undefined && req.method !== 'GET') {
            body = JSON.stringify(req.body);
            headers['Content-Type'] = 'application/json';
          }
          let bearer = '';
          if (oauth) {
            bearer = await this.#bearerToken(oauth, Math.max(1, started + timeoutMs - Date.now())); // the token fetch and the data request share one budget (deadline)
            for (const n of secretNeedles(bearer)) if (!needles.includes(n)) needles.push(n);
            if (io.signal?.aborted) throw new AbortedError('The call was aborted before it was sent');
            headers.Authorization = `Bearer ${bearer}`;
          }
          const res = await this.transport({ method: req.method, url: url.toString(), headers, body }, { ...guardOptionsFromEnv(this.env), timeoutMs: oauth ? Math.max(1, started + timeoutMs - Date.now()) : timeoutMs, maxRedirects: MAX_REDIRECTS, maxBytes: MAX_RESPONSE_BYTES });
          if (oauth && (res.status === 401 || res.status === 403)) this.#tokens.invalidate(oauth.connectorId, bearer);
          note(res.status, null);
          return res;
        } catch (err) {
          note(null, err instanceof Error ? err.message : String(err));
          // a vendor's echo of the bearer token or the client secret must not leave through the error either
          if (err instanceof Error) err.message = scrub(err.message);
          throw err;
        }
      },
    };
  }

  /**
   * Reads the stored objects a multipart request names and builds its body. Every file path is re-checked against the
   * workspace of the call here (the operation's own check is not trusted), the size and MIME type are bounded by the
   * operation's limits, and a storage failure is reported in one generic message with no path or detail.
   */
  async #multipartBody(spec: NonNullable<NativeRequest['multipart']>, workspaceId: string, signal?: AbortSignal): Promise<{ body: Buffer; contentType: string }> {
    const storage = this.storage;
    if (!storage) throw new InputError('The files could not be read');
    if (spec.files.length === 0) throw new InputError('A multipart request needs a file');
    if (spec.files.length > MULTIPART_MAX_FILES) throw new InputError('Too many files');
    // everything that needs no bytes is checked first: nothing is read from storage for a request that cannot be sent
    const paths: string[] = [];
    try {
      assertMultipartNames(spec.fields ?? {}, spec.files);
      for (const f of spec.files) {
        if (!isAuthorizedBlob(f.blob) || f.blob.bucket !== 'table-files') throw new Error('not authorised');
        paths.push(assertWorkspaceObject(f.blob.path, workspaceId));
      }
    } catch {
      throw new InputError('The files could not be read');
    }
    return this.#multipartSlots.run(async () => {
      const files: MultipartFile[] = [];
      let total = 0;
      for (const [i, f] of spec.files.entries()) {
        if (signal?.aborted) throw new AbortedError('The call was aborted before it was sent');
        let got: Awaited<ReturnType<StorageService['readObject']>>;
        // one signal for the caller's abort and the read timeout; the read is also raced against it, so a backend that ignores
        // the signal still cannot hold the permit
        const readSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.readTimeoutMs)]) : AbortSignal.timeout(this.readTimeoutMs);
        try {
          // the platform bound applies whatever the operation asks for
          got = await raceAbort(storage.readObject(f.blob.bucket, paths[i]!, Math.min(f.maxBytes, MULTIPART_MAX_FILE_BYTES, MULTIPART_MAX_TOTAL_BYTES - total), { signal: readSignal }), readSignal);
        } catch (e) {
          if (signal?.aborted) throw new AbortedError('The call was aborted before it was sent');
          throw new InputError(e instanceof ObjectTooLargeError ? 'The file is too large' : 'The files could not be read');
        }
        if (signal?.aborted) throw new AbortedError('The call was aborted before it was sent');
        if (!got) throw new InputError('The files could not be read');
        if (!f.mimes.includes(got.mime)) throw new InputError('The file type is not accepted');
        total += got.bytes.length;
        files.push({ field: f.field, filename: f.filename, mime: got.mime, bytes: got.bytes });
      }
      try {
        return buildMultipart(spec.fields ?? {}, files);
      } catch {
        throw new InputError('The files could not be read');
      }
    }, signal).catch((e: unknown) => {
      // aborted while waiting for a permit
      if (signal?.aborted && !(e instanceof InputError) && !(e instanceof AbortedError)) throw new AbortedError('The call was aborted before it was sent');
      throw e;
    });
  }

  async #performNative(prepared: PreparedCall, opts: { signal?: AbortSignal }): Promise<CallOutcome> {
    const started = Date.now();
    const n = prepared.native as NativeRun;
    if (n.skip) {
      const outcome: CallOutcome = { kind: 'response', result: { status: 200, headers: {}, text: '', url: '' }, durationMs: 0, retryAfterSeconds: null };
      NATIVE_RUNS.set(outcome, { result: null, exchanges: [] });
      return outcome;
    }
    const exchanges: NativeExchange[] = [];
    const inflight: NativeTransportIo['inflight'] = new Set();
    let closed = false; // once the outcome is settled, a late completion of a call still in flight is dropped
    const signal = opts.signal;
    let result: NativeResult;
    let onAbort: (() => void) | undefined;
    let began = 0;
    try {
      if (signal?.aborted) throw new AbortedError('The call was aborted before it was sent');
      const transport = n.transport({
        record: (e) => {
          if (!closed) exchanges.push(e);
        },
        inflight,
        ...(signal ? { signal } : {}),
      });
      // `began` counts only requests that really start: an abort before a send is not a send (so an abort before the first one is sent:false)
      const run = n.op.perform(n.state, {
        send: (req) => {
          if (signal?.aborted) return Promise.reject(new AbortedError('The call was aborted before it was sent'));
          began++;
          return transport.send(req);
        },
      });
      const aborted = signal
        ? new Promise<never>((_, reject) => {
            onAbort = () => reject(new AbortedError('The call was aborted'));
            signal.addEventListener('abort', onAbort, { once: true });
          })
        : null;
      try {
        result = await (aborted ? Promise.race([run, aborted]) : run);
      } catch (err) {
        run.catch(() => undefined);
        throw err;
      }
    } catch (err) {
      const wasAborted = err instanceof AbortedError;
      // like a template call: an abort once an exchange began is sent (the request may still complete upstream), an abort before is not
      result = {
        kind: 'error',
        error: err instanceof Error ? err.message : String(err),
        blocked: err instanceof InputError || err instanceof BlockedRequestError,
        sent: wasAborted ? began > 0 : exchanges.length > 0 || sentFromError(err),
        ...(wasAborted ? { aborted: true } : {}),
      };
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    // a call still in flight when the outcome settled (an abort) was made: it is ledgered as unanswered, its late result dropped
    closed = true;
    for (const f of inflight) exchanges.push({ method: f.method, path: prepared.scrub(f.path), status: null, error: 'The call was aborted before an answer', durationMs: Date.now() - f.started });
    inflight.clear();
    const durationMs = Date.now() - started;
    const outcome: CallOutcome =
      result.kind === 'response'
        ? { kind: 'response', result: result.result, durationMs, retryAfterSeconds: result.result.status < 200 || result.result.status >= 300 ? retryDelaySeconds(result.result.headers) : null }
        : { kind: 'error', error: result.error, blocked: result.blocked === true, sent: result.sent ?? true, ...(result.aborted ? { aborted: true } : {}), retryAfterSeconds: null, durationMs };
    NATIVE_RUNS.set(outcome, { result, exchanges });
    return outcome;
  }

  /** `finish` of a native operation, in the caller's transaction; its writes and the ledger rows commit or roll back together. */
  async #finishNative(tx: Transaction<DB>, ctx: TenantContext, p: PreparedCall, outcome: CallOutcome): Promise<ExecuteResult | FinishRetry> {
    const n = p.native as NativeRun;
    const run = NATIVE_RUNS.get(outcome);
    let raw: ExecuteResult | FinishRetry;
    if (n.skip) {
      raw = n.skip;
    } else {
      const result: NativeResult = run?.result ?? { kind: 'error', error: PROCESS_NOTE, sent: true };
      // earlier exchanges of a multi-call operation: one row each (the last one is the call's own row below)
      for (const e of (run?.exchanges ?? []).slice(0, -1)) await this.#recordExchange(tx, ctx, p, e);
      await sql`savepoint wb_native_finish`.execute(tx);
      try {
        raw = await n.op.finish(tx, n.ctx, n.state, result);
        await sql`release savepoint wb_native_finish`.execute(tx);
      } catch (err) {
        await sql`rollback to savepoint wb_native_finish`.execute(tx).catch(() => undefined);
        // the provider call already happened: a transient database error must not become a permanent failure of the job.
        // It is rethrown so the whole finish transaction is retried (#finishNativeInTx) or, for the phase driver, redelivered.
        if (isTransientPg(err)) throw err;
        this.#log.error(`native operation finish failed (request ${ctx.requestId}, operation ${p.connectorKey}.${p.operationKey}, ${errName(err)})`);
        raw = { call_id: p.callId, ok: false, status: null, output: null, error: PROCESS_NOTE };
      }
    }
    const retry = 'retryInSeconds' in raw ? raw : null;
    // post_action: the job is re-sent; any other context gets the failure back and decides for itself
    const retryNote = p.context === 'post_action' ? 'The call will be retried' : 'The service could not complete the call right now; try again shortly';
    const answer: ExecuteResult = retry ? { call_id: p.callId, ok: false, status: null, output: null, error: retryNote } : (raw as ExecuteResult);
    const assembled = this.#assembleNative(ctx, p, answer, outcome, n.skip !== undefined);
    if (retry) assembled.result.responseClass = 'retryable';
    let final: ExecuteResult;
    if (n.skip) {
      const rec = await this.#record(tx, ctx, p, assembled.row);
      final = { ...assembled.result, call_id: rec.id };
      // nothing was sent, so there is nothing to count; but an elected half-open probe must hand its slot back
      if (this.breaker && p.probe && rec.fresh && !p.test) await this.breaker.release(ctx.workspaceId, `${p.connectorKey}.${p.operationKey}`, tx).catch(() => undefined);
    } else final = await this.#writeLedger(tx, ctx, p, assembled, outcome);
    // the operation's own delay is a floor: the job backoff of this attempt and the provider's retry hint (x-ratelimit-retry) both apply, like a template call
    if (retry) return p.context === 'post_action' ? { retryInSeconds: Math.max(retry.retryInSeconds, backoffSeconds(p.attempt), outcome.retryAfterSeconds ?? 0) } : final;
    return final;
  }

  async #finishNativeInTx(ctx: TenantContext, p: PreparedCall, outcome: CallOutcome, inTx: <T>(fn: (tx: Transaction<DB>) => Promise<T>) => Promise<T>): Promise<ExecuteResult> {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await inTx((tx) => this.finishCall(tx, ctx, p, outcome));
        return 'retryInSeconds' in r ? { call_id: '', ok: false, status: null, output: null, error: PROCESS_NOTE } : r;
      } catch (err) {
        this.#log.error(`integration native finish transaction failed (request ${ctx.requestId}, operation ${p.connectorKey}.${p.operationKey}, attempt ${attempt}, ${errName(err)})`);
        if (attempt >= 2) return { call_id: '', ok: false, status: null, output: null, error: PROCESS_NOTE };
      }
    }
  }

  async #recordExchange(tx: Transaction<DB>, ctx: TenantContext, p: PreparedCall, e: NativeExchange): Promise<void> {
    const ok = e.status !== null && e.status >= 200 && e.status < 300;
    try {
      await this.ledger.log(
        ctx,
        {
          id: uuidv7(), operation_id: p.operationId, connector_key: p.connectorKey, operation_key: p.operationKey, table_id: p.rowRef?.tableId ?? null,
          row_id: p.rowRef?.rowId ?? null, run_id: p.runId ?? null, context: p.context, inputs: null, ok, status_code: e.status, output: null,
          error: e.error === null ? null : sanitizeForLedger(p.scrub(e.error)), duration_ms: e.durationMs,
        },
        tx,
      );
    } catch {
      // the ledger never changes the answer; a failed extra row is dropped (LedgerService.log undid it in its savepoint)
    }
  }

  /** The ledger row and answer of a native call: everything passes the scrubber; a failure drops the data, keeps the fact. */
  #assembleNative(ctx: TenantContext, p: PreparedCall, r: ExecuteResult, outcome: CallOutcome, skipped: boolean): { result: ExecuteResult; row: LedgerRow } {
    const n = p.native as NativeRun;
    const base = {
      id: p.callId, operation_id: p.operationId, connector_key: p.connectorKey, operation_key: p.operationKey, table_id: p.rowRef?.tableId ?? null,
      row_id: p.rowRef?.rowId ?? null, run_id: p.runId ?? null, context: p.context, duration_ms: outcome.durationMs,
    };
    try {
      const clean = p.scrub;
      const output = clean(r.output ?? null);
      const error = r.error === null || r.error === undefined ? null : clean(r.error);
      let inputs: unknown = null;
      try {
        inputs = sanitizeForLedger(clean(n.op.ledgerInputs?.(n.input) ?? null));
      } catch {
        inputs = null;
      }
      const result: ExecuteResult = { call_id: p.callId, ok: r.ok, status: r.status ?? null, output, error };
      if (!r.ok) result.responseClass = r.responseClass ?? (skipped ? 'permanent' : classOfOutcome(outcome));
      return {
        result,
        row: { ...base, inputs, ok: r.ok, status_code: r.status ?? null, output: capJson(sanitizeForLedger(output), LEDGER_OUTPUT_BYTES), error: error === null ? null : sanitizeForLedger(error) },
      };
    } catch (err) {
      this.#log.error(`native response cleaning failed (request ${ctx.requestId}, operation ${p.connectorKey}.${p.operationKey}, ${errName(err)})`);
      return {
        result: { call_id: p.callId, ok: false, status: null, output: null, error: PROCESS_NOTE, responseClass: 'permanent' },
        row: { ...base, inputs: null, ok: false, status_code: null, output: null, error: PROCESS_NOTE },
      };
    }
  }

  /**
   * One insert, then one retry with a minimal row. Inside a caller's transaction a failed statement aborts the whole
   * transaction, so each attempt is a savepoint (`LedgerService.log` with `tx`). A unique violation on the row id means
   * this call was already recorded (finish ran twice for one prepared call): the id is returned, nothing is duplicated.
   */
  async #record(tx: Transaction<DB>, ctx: TenantContext, p: PreparedCall, row: LedgerRow): Promise<{ id: string; fresh: boolean }> {
    const recorded = (err: unknown): boolean => {
      const e = err as { code?: unknown; constraint?: unknown } | null;
      return e?.code === '23505' && e?.constraint === 'integration_calls_pkey';
    };
    try {
      return { id: await this.ledger.log(ctx, row, tx), fresh: true };
    } catch (first) {
      if (recorded(first)) return { id: p.callId, fresh: false };
      try {
        return { id: await this.ledger.log(ctx, { ...row, operation_id: null, table_id: null, row_id: null, run_id: null, inputs: null, output: null, error: LEDGER_NOTE }, tx), fresh: true };
      } catch (second) {
        if (recorded(second)) return { id: p.callId, fresh: false };
        this.#log.error(`integration ledger write failed (request ${ctx.requestId}, operation ${p.connectorKey}.${p.operationKey}, context ${p.context}, first ${errName(first)}, retry ${errName(second)})`);
        return { id: '', fresh: true };
      }
    }
  }
}

/** A transient Postgres failure (serialization, deadlock, lock not available, statement timeout): worth running again. */
function isTransientPg(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TRANSIENT_PG.has(code);
}

/** A `PreparedCall` that lost its memory-only parts (copied, cloned, deserialised) cannot be performed or finished. */
/** Pack providers whose connector is an OAuth2 client-credentials one (the token URL is the pack's own base + /oauth/token). */
const OAUTH_PACKS: ReadonlySet<string> = new Set(['uber']);

/** The client-credentials parameters of a connector; `InputError` (the call is blocked, never sent) when the config or secret is incomplete. */
function oauthCallOf(connector: ConnectorDTO, secret: string | null, linkedClientId: string | null = null): OAuthCall {
  const { tokenUrl, scope } = connector.authConfig;
  const clientId = linkedClientId ?? connector.authConfig.clientId;
  if (typeof tokenUrl !== 'string' || tokenUrl === '') throw new InputError('The connector has no token URL');
  if (typeof clientId !== 'string' || clientId === '') throw new InputError(clientIdSecretName(connector.authConfig.clientId) === null ? 'The connector has no client id' : 'The connector client id secret is not set');
  if (scope !== undefined && typeof scope !== 'string') throw new InputError('The connector scope must be text');
  if (!secret) throw new InputError('The connector has no secret set');
  return { connectorId: connector.id, tokenUrl, clientId, ...(scope ? { scope } : {}), secret };
}

function assertPerformable(p: PreparedCall): void {
  if (p.request === null && p.renderError === null && !p.native) throw new Error('PreparedCall is not usable: its request is missing (was it copied or serialised?)');
  if (p.request === undefined || p.scrub === undefined || p.resolved === undefined) throw new Error('PreparedCall is not usable: its memory-only parts are missing (was it copied or serialised?)');
}

/** A value-free description of an error for server logs: its name and Postgres code, never its message. */
function errName(e: unknown): string {
  const x = e as { name?: unknown; code?: unknown } | null;
  return `${typeof x?.name === 'string' ? x.name : 'Error'}${typeof x?.code === 'string' ? `/${x.code}` : ''}`;
}

/** The rendered URL (built before any secret is attached to a request) must have the connector's origin. */
function assertSameOrigin(url: string, connector: Pick<ConnectorDTO, 'baseUrl'>): void {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    throw new InputError('The rendered URL is invalid');
  }
  if (origin !== new URL(connector.baseUrl).origin) throw new InputError("The rendered path leaves the connector's host");
}

/** Whether the transport ended on another URL than the one requested (it follows same-host redirects; every hop was sent). */
function wasRedirected(requested: string, final: string): boolean {
  try {
    return new URL(requested).toString() !== new URL(final).toString();
  } catch {
    return requested !== final;
  }
}

/**
 * The class of a failed outcome (see `classifyResponse`): a response that reached here with a status < 400 failed its success
 * condition. A `retryable` answer from the END of a redirect chain is `unknown`: an earlier hop (a POST) was sent and may have
 * applied its effect, so a non-idempotent operation must never be blindly re-sent.
 */
function classOfOutcome(outcome: CallOutcome): ResponseClass {
  if (outcome.kind === 'response') {
    const cls = classifyResponse(outcome.result, true);
    return cls === 'retryable' && outcome.redirected ? 'unknown' : cls;
  }
  return classifyResponse(outcome.blocked ? new BlockedRequestError(outcome.error) : new Error(outcome.error), outcome.sent);
}

/** Success condition, output mapping and output schema over a parsed response. */
function interpret(op: IntegrationOperation, status: number, body: unknown): { ok: boolean; output: unknown; error: string | null } {
  if (!isSuccess(op.successCondition, status, body)) {
    return { ok: false, output: null, error: op.errorMessage ?? `The service answered HTTP ${status}` };
  }
  const mapping = op.outputMapping ?? {};
  const structured = body !== null && typeof body === 'object';
  if (!structured && Object.values(mapping).some((path) => path !== '$')) {
    return { ok: false, output: null, error: "The service's response isn't JSON, so the output mapping can't be applied" };
  }
  const output = mapResponse(body, mapping);
  if (op.outputSchema && op.outputSchema.type) {
    const r = validate(op.outputSchema, output);
    if (!r.ok) {
      const first = r.issues[0];
      return { ok: false, output: null, error: `Response doesn't match the output schema: ${first.path || '(root)'} ${first.message}` };
    }
  }
  return { ok: true, output, error: null };
}
