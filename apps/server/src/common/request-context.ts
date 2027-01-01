import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { ApiKeyPrincipal } from '../modules/api-keys/api-key-auth.service';
import type { PlatformPermissionKey, PlatformRole, ResolvedAccess, TraceContext } from '@wb/types';

// 02-interfaces.md §4
export type ActorKind = 'user' | 'workflow' | 'inflow' | 'system';
/** Derived actor lists (`actor.reports.<key>` / `actor.team.<key>`) resolved for one actor; see `modules/access/scope/derived.ts`. */
export interface DerivedLists {
  reports: Record<string, string[]>;
  team: Record<string, string[]>;
  /** Lists a cap cut short (`team.<key>` / `reports.<key>`, and which cap), for explain; never an error. */
  truncated: { list: 'reports' | 'team'; key: string; cap: 'depth' | 'ids' }[];
}
export interface Actor {
  kind: ActorKind;
  userId: string | null;
  workflowId?: string;
  syncId?: string;
  /**
   * Set by `JwtGuard` only, when the request authenticated with an API key (CE-A3): the key's id. A key has scopes, not roles, and
   * is otherwise a `system` actor; access resolution tests this BEFORE the generic non-user branch so a key never reads a
   * masked column, and the access cache key includes it. Anything that copies an actor for later work must keep it.
   */
  apiKeyId?: string;
  /**
   * Set by `JwtGuard` only, with `apiKeyId`, from the `X-On-Behalf-Of` header or its aliases `X-Frappe-User`, `X-Actor` (CE-I6, SP-REQ-5): the person a trusted integration says it acts for.
   * Attribution for the audit log and nothing else: it grants no access and is never read by access resolution.
   */
  onBehalfOf?: string;
  roles: string[];
  attributes: Record<string, unknown>;
  /** Set by the access layer for the lists a scope reads (never by guards); absent otherwise. */
  derived?: DerivedLists;
  /**
   * (Track X) Set by `TenantGuard` only, from a live break-glass grant: the actor reads one workspace read-only. `includeHidden`
   * is true only while the grant's hidden-columns flag is `approved`; `includeHiddenState` is the flag itself (for `MeDTO`).
   */
  breakGlass?: { grantId: string; expiresAt: string; includeHidden: boolean; includeHiddenState: 'none' | 'pending' | 'approved' | 'refused' };
}
export interface TenantContext {
  workspaceId: string;
  actor: Actor;
  requestId: string;
  /** (tracing) the trace this transaction belongs to; `DbService` binds it to the transaction. Absent: the request's own, if any. */
  trace?: TraceContext;
}

/** The actor of a job's own writes: no user. */
export const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };

/** The tenant context of a job running as the system in one workspace. */
export const systemContext = (workspaceId: string, requestId: string): TenantContext => ({ workspaceId, actor: SYSTEM_ACTOR, requestId });

/**
 * Per-request state. `actor` is null until `JwtGuard` (or the internal-token check) authenticates the request;
 * `workspaceId` is set by `TenantGuard`. Guards mutate this object in place.
 */
export interface RequestContext {
  requestId: string;
  actor: Actor | null;
  workspaceId?: string;
  /** (tracing) minted by `requestContextMiddleware` for a mutating request (one trace per user action); reads have none. */
  trace?: TraceContext;
  /** (N) The verified `x-wb-internal` claims on `@Internal()` routes (the actor is then `system`). */
  internal?: { sub: string; scope: string; workspaceId?: string };
  /**
   * (FF4) Set by `JwtGuard` for `Authorization: Bearer wb_…` requests: the authenticated per-client API key. The actor is then
   * `system` (no user) and `workspaceId` is the key's workspace; `TenantGuard` refuses every other workspace.
   */
  apiKey?: ApiKeyPrincipal;
  /** (N, Rev 7 H2) the highest commit LSN of this request's writing transactions; read via `DbService.lastCommitLsn()`. */
  lastCommitLsn?: string;
  /** Set by `ConfigLockInterceptor` on a `@ConfigWrite()` route: every write transaction of this request re-checks the lock inside itself (`assertConfigWritable`). */
  configWrite?: boolean;
  /** (N, Rev 6) `x-wb-min-lsn` on a GET, validated by `LsnInterceptor`; controllers pass it to `withTenantRead`'s `minLsn`. */
  minLsn?: string | null;
  /** (N, Rev 6) set by `withTenant`/`withDdl`: this request already opened a write transaction, so `withTenantRead` never uses a replica. */
  usedWriteTx?: boolean;
  /** `AccessService.effectiveAccess` cache, keyed by tableId (Track K Task 10: cached per request). */
  accessCache?: Map<string, Promise<ResolvedAccess>>;
  /** (Track X) the verified access token's authenticator assurance level; set by `JwtGuard` on user tokens. */
  jwt?: { aal: 'aal1' | 'aal2'; /** the Better Auth session this token was minted from (absent on a token minted before `sid` existed) */ sid?: string };
  /** (Track X) set by `PlatformGuard` on `@PlatformRoute` routes: the caller's platform role, read fresh for this request. */
  platform?: { role: PlatformRole | null; permissions: PlatformPermissionKey[]; aal: 'aal1' | 'aal2' };
}

const storage = new AsyncLocalStorage<RequestContext>();

/** The current request's context; throws outside a request (or a `runWithRequestContext` scope). */
export function getRequestContext(): RequestContext {
  const ctx = storage.getStore();
  if (!ctx) throw new Error('getRequestContext() called outside a request context');
  return ctx;
}

/** Like `getRequestContext` but returns undefined outside a request (logging, filters). */
export const tryGetRequestContext = (): RequestContext | undefined => storage.getStore();

/** Runs `fn` with its own context (jobs, scripts, tests). */
export const runWithRequestContext = <T>(ctx: RequestContext, fn: () => T): T => storage.run(ctx, fn);

/**
 * Runs `fn` in a job's own request scope unless one is already open: the per-request caches (`accessCache`) then work
 * for the whole phase, not once per call. A background job has no request, so without this every row write of an
 * inflow page recomputed the table's access from scratch (about 140 table-meta loads per row).
 */
export function runInJobScope<T>(workspaceId: string, fn: () => T): T {
  // An outer scope of the same workspace (or one with no workspace yet) is reused; another workspace's cache is never shared.
  const outer = storage.getStore();
  if (outer && (outer.workspaceId === undefined || outer.workspaceId === workspaceId)) return fn();
  return storage.run({ requestId: randomUUID(), actor: null, workspaceId }, fn);
}

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accepts a caller's `x-request-id` when it is a sane token, else generates a UUID. */
export function requestIdFrom(header: unknown): string {
  const v = Array.isArray(header) ? header[0] : header;
  return typeof v === 'string' && REQUEST_ID_RE.test(v) ? v : randomUUID();
}

/**
 * Express middleware, registered before the body parser: resolves the request id, echoes it as `x-request-id` (also on
 * errors such as 413) and opens the AsyncLocalStorage scope for the rest of the request.
 */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = requestIdFrom(req.headers['x-request-id']);
  (req as Request & { id?: string }).id = requestId;
  res.setHeader('x-request-id', requestId);
  // one trace per user action: a mutating verb mints one, a read does not. `x-trace-id` is ignored (only a service identity may set it).
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  storage.run({ requestId, actor: null, ...(mutating ? { trace: { traceId: randomUUID(), causedBy: null } } : {}) }, next);
}
