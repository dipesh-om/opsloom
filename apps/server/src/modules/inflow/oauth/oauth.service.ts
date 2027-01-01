import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { BaseRole, OAuthStartDTO, PermissionKey } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { scrubSecret, secretNeedles } from '../../../common/http/scrub';
import { tryGetRequestContext, type TenantContext } from '../../../common/request-context';
import { ENV, type Env } from '../../../config/env';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { resolvePermissions } from '../../workspace/rbac';
import { InflowSecretStore } from '../connections/secret-store';
import type { ConnectionRuntime } from '../registry/connector';
import { InflowFetchError } from '../runtime/errors';
import { InflowHttp } from '../runtime/http';
import { type OAuthProvider, oauthProvider } from './providers';
import { bindingHash, LAUNCH_TTL_SECONDS, signLaunch, signState, STATE_TTL_SECONDS, verifyLaunch, verifyState } from './state';

/** A token that expires within this window is refreshed before use. */
const REFRESH_WINDOW_MS = 60_000;
const DEFAULT_EXPIRES_IN_SECONDS = 3600;
/** The refresh call holds a pooled connection and the advisory lock, so it gets its own short timeout (not the run limit). */
const REFRESH_TIMEOUT_MS = 10_000;
/** Waiters on the refresh advisory lock give up after this (a retryable failure, not an errored connection). */
const REFRESH_LOCK_TIMEOUT_MS = 15_000;
/** Name of the cookie binding a flow to the browser that started it; path-scoped to the callback route. */
export const oauthCookieName = (provider: string): string => `wb_oauth_${provider}`;

/** Upper bound on a token's lifetime we honour (a provider sending `expires_in: 1e20` must not overflow a Date). */
const MAX_EXPIRES_IN_SECONDS = 365 * 24 * 3600;

/** What Vault `oauth:<connectionId>` holds. */
interface StoredTokens {
  access_token: string;
  refresh_token: string;
  expires_at: string;
}

/** `inflow_connections.oauth`: metadata only, never a token. */
interface OAuthMeta {
  provider?: string;
  connected?: boolean;
  expiresAt?: string | null;
  scope?: string | null;
  pendingNonce?: string | null;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

const oauthSecretName = (connectionId: string): string => `oauth:${connectionId}`;
const reqId = (): string => tryGetRequestContext()?.requestId ?? randomUUID();
const asMeta = (v: unknown): OAuthMeta => (v !== null && typeof v === 'object' ? (v as OAuthMeta) : {});
const safeEqual = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

function parseTokens(raw: string | null): StoredTokens | null {
  if (raw === null) return null;
  try {
    const t = JSON.parse(raw) as Partial<StoredTokens>;
    return typeof t.access_token === 'string' && typeof t.refresh_token === 'string' && typeof t.expires_at === 'string' ? (t as StoredTokens) : null;
  } catch {
    return null;
  }
}

/** The `error` field of an OAuth error body carried in an `InflowHttp` message (`HTTP 400: {json}`), or null. */
function oauthErrorOf(message: string): string | null {
  const at = message.indexOf('{');
  if (at < 0) return null;
  try {
    const b = JSON.parse(message.slice(at)) as { error?: unknown };
    return typeof b.error === 'string' ? b.error : null;
  } catch {
    return null;
  }
}

const isFresh = (t: StoredTokens): boolean => Date.parse(t.expires_at) - Date.now() > REFRESH_WINDOW_MS;

/**
 * Track H Task 1: OAuth 2.0 authorization-code flow for Inflow connections, and the access token every OAuth connection
 * fetches with.
 *
 * Tokens live only in Vault (`oauth:<connectionId>`, JSON `{access_token, refresh_token, expires_at}`); the connection row
 * keeps `{provider, connected, expiresAt, scope, pendingNonce}`. `state` is signed and its nonce single-use.
 * `getAccessToken` refreshes a token that expires within 60 s under `pg_advisory_xact_lock(hashtextextended('inflow_oauth:' || id, 0))`,
 * re-reading after the lock, so concurrent callers make one token call. A revoked grant (`invalid_grant`) marks the
 * connection `status='error'`, `connected=false` and fails non-retryably with `oauth_revoked`.
 */
@Injectable()
export class InflowOAuthService {
  readonly #log = new Logger(InflowOAuthService.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: DbService,
    private readonly vault: InflowSecretStore,
    private readonly http: InflowHttp,
  ) {}

  /** `GET /v1/inflow/oauth/:provider/start` (the caller already holds `manage_inflow` on the connection's workspace). */
  async start(ctx: TenantContext, providerKey: string, connectionId: string): Promise<OAuthStartDTO> {
    const p = this.#provider(providerKey);
    if (!p) throw notFound();
    // the state names the user who may finish the flow: only a signed-in user can start one
    const userId = ctx.actor.kind === 'user' ? ctx.actor.userId : null;
    if (userId === null) throw new PlatformError('forbidden', 'Only a signed-in user can connect an account.');
    return this.db.withTenant(ctx, async (tx) => {
      await this.#lock(tx, connectionId); // a refresh or a callback store of this connection finishes before the nonce is written
      const row = await tx
        .selectFrom('inflow_connections')
        .select(['connector_key', 'oauth'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', connectionId)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw notFound();
      if (row.connector_key !== p.connectorKey) {
        throw new PlatformError('invalid_config', `This connection does not use ${p.key} OAuth.`, { connectorKey: row.connector_key });
      }
      if (!p.clientId || !p.clientSecret) {
        throw new PlatformError('invalid_config', `${p.key} OAuth is not configured on this server.`, { provider: p.key });
      }
      const prev = asMeta(row.oauth);
      const nonce = randomBytes(18).toString('base64url');
      const binding = randomBytes(24).toString('base64url');
      const meta: OAuthMeta = {
        provider: p.key,
        connected: prev.connected === true,
        expiresAt: prev.expiresAt ?? null,
        scope: prev.scope ?? p.scopes.join(' '),
        pendingNonce: nonce,
      };
      await tx.updateTable('inflow_connections').set({ oauth: JSON.stringify(meta) }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', connectionId).execute();
      const state = signState(
        { c: connectionId, w: ctx.workspaceId, u: userId, p: p.key, n: nonce, b: bindingHash(binding), exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS },
        this.env.OAUTH_STATE_SECRET,
      );
      const url = new URL(p.authorizeUrl);
      url.searchParams.set('client_id', p.clientId);
      url.searchParams.set('redirect_uri', this.#redirectUri(p));
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', p.scopes.join(' '));
      url.searchParams.set('state', state);
      for (const [k, v] of Object.entries(p.extraAuthorizeParams)) url.searchParams.set(k, v);
      // The builder calls `start` cross-origin, so a cookie set here would never be stored. The browser instead navigates
      // (top level) to this short-lived signed launch URL, which sets the binding cookie first-party and redirects on.
      const launch = new URL(`${this.env.PLATFORM_PUBLIC_URL.replace(/\/+$/, '')}/v1/inflow/oauth/${p.key}/launch`);
      launch.searchParams.set(
        't',
        signLaunch({ p: p.key, b: binding, to: url.toString(), exp: Math.floor(Date.now() / 1000) + LAUNCH_TTL_SECONDS }, this.env.OAUTH_STATE_SECRET),
      );
      return { url: launch.toString() };
    });
  }

  /**
   * `GET /v1/inflow/oauth/:provider/launch?t=` (public, signed): the browser-binding cookie value and the provider URL to
   * send the browser to, or null for a token that is forged, expired or for another provider.
   */
  launch(providerKey: string, token: unknown): { binding: string; to: string } | null {
    try {
      const l = verifyLaunch(token, this.env.OAUTH_STATE_SECRET, providerKey);
      return { binding: l.b, to: l.to };
    } catch {
      return null;
    }
  }

  /** Where the browser lands when a launch or callback cannot be trusted (no verifiable workspace). */
  failureRedirect(): string {
    return `${this.#builder()}/?oauth=error&reason=invalid_state`;
  }

  /**
   * `GET /v1/inflow/oauth/:provider/callback` (public). Never throws: every outcome is a redirect to the builder
   * (02 §7): `oauth=connected`, or `oauth=error&reason=invalid_state|token_exchange_failed`. A state that cannot be
   * verified has no trustworthy workspace, so it goes to the no-workspace fallback.
   */
  async callback(providerKey: string, code: string | undefined, stateParam: string | undefined, providerError?: string, binding?: string): Promise<{ redirect: string }> {
    const fallback = { redirect: `${this.#builder()}/?oauth=error&reason=invalid_state` };
    const p = this.#provider(providerKey);
    if (!p || !stateParam) return fallback;
    let st;
    try {
      st = verifyState(stateParam, this.env.OAUTH_STATE_SECRET, new Date(), p.key);
    } catch {
      return fallback;
    }
    // the browser finishing the flow must be the one that started it (login CSRF): checked before the nonce is burnt
    if (!binding || !safeEqual(bindingHash(binding), st.b)) return fallback;
    try {
      // 1. the state must still describe a live request of a user who may connect: nonce, connector, membership
      const gate = await this.db.withWorker(st.w, reqId(), async (tx) => {
        const ws = await tx.selectFrom('workspaces').select(['slug', 'status']).where('id', '=', st.w).executeTakeFirst();
        // a suspended or deleting workspace takes no new grant (SP-CB-07): refused before the nonce is burnt and before the code exchange, revealing nothing about it
        if (!ws || ws.status !== 'active') return null;
        const conn = await tx
          .selectFrom('inflow_connections')
          .select(['connector_key', 'oauth'])
          .where('workspace_id', '=', st.w)
          .where('id', '=', st.c)
          .forUpdate()
          .executeTakeFirst();
        const meta = asMeta(conn?.oauth);
        const pending = typeof meta.pendingNonce === 'string' ? meta.pendingNonce : null;
        if (!conn || conn.connector_key !== p.connectorKey || pending === null || !safeEqual(pending, st.n)) return { slug: ws.slug, ok: false };
        // single use: burnt now, whatever happens next
        await tx
          .updateTable('inflow_connections')
          .set({ oauth: JSON.stringify({ ...meta, pendingNonce: null }) })
          .where('workspace_id', '=', st.w)
          .where('id', '=', st.c)
          .execute();
        return { slug: ws.slug, ok: await this.#mayManage(tx, st.w, st.u) };
      });
      if (!gate) return fallback;
      const to = (result: string): { redirect: string } => ({
        redirect: `${this.#builder()}/w/${gate.slug}/connections?connection=${st.c}&oauth=${result}`,
      });
      if (!gate.ok) return to('error&reason=invalid_state');
      if (!code || providerError) return to('error&reason=token_exchange_failed');

      // 2. the code exchange, with no transaction open
      let tokens: TokenResponse;
      try {
        tokens = await this.#tokenCall(p, st.w, st.c, { grant_type: 'authorization_code', code, redirect_uri: this.#redirectUri(p) }, [code]);
      } catch (e) {
        this.#log.warn(`OAuth code exchange failed for connection ${st.c}: ${e instanceof InflowFetchError ? (e.code ?? `http ${e.status}`) : 'error'}`);
        return to('error&reason=token_exchange_failed');
      }

      // the grant must cover what the connector reads (an omitted `scope` means "as requested", RFC 6749 §5.1)
      if (typeof tokens.scope === 'string') {
        const granted = tokens.scope.split(/\s+/);
        if (!p.scopes.every((s) => granted.includes(s))) {
          this.#log.warn(`OAuth grant for connection ${st.c} lacks a required scope`);
          return to('error&reason=token_exchange_failed');
        }
      }

      // 3. store it
      const stored = await this.db.withWorker(st.w, reqId(), async (tx) => {
        await this.#lock(tx, st.c); // serialised with refresh and `start`: a refresh in flight finishes first, then these tokens replace its
        // the workspace may have been deleted or suspended while the code was exchanged: nothing is stored then (the share lock waits for a delete in flight)
        const live = await tx.selectFrom('workspaces').select('status').where('id', '=', st.w).forShare().executeTakeFirst();
        if (live?.status !== 'active') return false;
        const conn = await tx.selectFrom('inflow_connections').select(['oauth', 'status']).where('workspace_id', '=', st.w).where('id', '=', st.c).forUpdate().executeTakeFirst();
        if (!conn) return false;
        const old = parseTokens(await this.vault.get(tx, st.w, oauthSecretName(st.c)));
        const access = typeof tokens.access_token === 'string' ? tokens.access_token : '';
        const refresh = typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '' ? tokens.refresh_token : (old?.refresh_token ?? '');
        if (!access || !refresh) return false; // no refresh token means the connection would die within the hour
        const expiresAt = this.#expiry(tokens.expires_in);
        await this.vault.put(tx, st.w, oauthSecretName(st.c), JSON.stringify({ access_token: access, refresh_token: refresh, expires_at: expiresAt } satisfies StoredTokens));
        const meta: OAuthMeta = {
          provider: p.key,
          connected: true,
          expiresAt,
          scope: typeof tokens.scope === 'string' && tokens.scope !== '' ? tokens.scope : p.scopes.join(' '),
          // a newer `start` may have landed while we exchanged the code: its nonce stays
          pendingNonce: asMeta(conn.oauth).pendingNonce === st.n ? null : (asMeta(conn.oauth).pendingNonce ?? null),
        };
        await tx
          .updateTable('inflow_connections')
          .set({ oauth: JSON.stringify(meta), ...(conn.status === 'error' ? { status: null } : {}) })
          .where('workspace_id', '=', st.w)
          .where('id', '=', st.c)
          .execute();
        return true;
      });
      return stored ? to('connected') : to('error&reason=token_exchange_failed');
    } catch (e) {
      this.#log.warn(`OAuth callback failed: ${e instanceof Error ? e.name : 'error'}`);
      return fallback;
    }
  }

  /**
   * The access token of an OAuth connection, refreshed when it expires within 60 s. Throws a non-retryable
   * `InflowFetchError` with code `oauth_not_connected` (no grant yet) or `oauth_revoked` (the provider refused the refresh
   * token, now or earlier); transport failures of the refresh call are retryable as `InflowHttp` classifies them.
   */
  async getAccessToken(ws: string, connectionId: string): Promise<string> {
    const first = await this.db.withWorker(ws, reqId(), (tx) => this.#load(tx, ws, connectionId));
    if (first.tokens && first.connected && isFresh(first.tokens)) return first.tokens.access_token;
    this.#assertUsable(first);

    const out = await this.db.withWorker(ws, reqId(), async (tx) => {
      // a waiter behind a slow refresh fails with 55P03 after the lock timeout: retryable, never an errored connection
      await sql`select set_config('lock_timeout', ${`${REFRESH_LOCK_TIMEOUT_MS}ms`}, true)`.execute(tx);
      try {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`inflow_oauth:${connectionId}`}::text, 0))`.execute(tx);
      } catch (e) {
        if ((e as { code?: string }).code === '55P03') {
          throw new InflowFetchError('oauth_refresh_busy: another refresh of this connection is taking too long', { retryable: true, code: 'oauth_refresh_busy' });
        }
        throw e;
      }
      const cur = await this.#load(tx, ws, connectionId); // another caller may have refreshed while we waited
      if (cur.tokens && cur.connected && isFresh(cur.tokens)) return { token: cur.tokens.access_token, revoked: false };
      this.#assertUsable(cur);
      const tokens = cur.tokens as StoredTokens;
      const p = this.#provider(cur.meta.provider ?? 'google');
      if (!p) throw new InflowFetchError('oauth_not_connected: unknown OAuth provider', { code: 'oauth_not_connected' });
      let res: TokenResponse;
      try {
        res = await this.#tokenCall(p, ws, connectionId, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, [tokens.refresh_token], REFRESH_TIMEOUT_MS);
      } catch (e) {
        if (e instanceof InflowFetchError && e.code === 'invalid_grant') {
          const now = await this.#reload(tx, ws, connectionId);
          // the connection was reconnected while we called with the old refresh token: that failure says nothing about the new grant
          if (now.tokens?.refresh_token !== tokens.refresh_token) return this.#superseded(now);
          await tx
            .updateTable('inflow_connections')
            .set({ status: 'error', oauth: JSON.stringify({ ...now.meta, connected: false }) })
            .where('workspace_id', '=', ws)
            .where('id', '=', connectionId)
            .execute();
          return { token: '', revoked: true }; // committed, then thrown below: a rollback would lose the mark
        }
        if (e instanceof InflowFetchError && !e.retryable) {
          throw new InflowFetchError(`oauth_refresh_failed: ${e.message}`, { status: e.status, code: 'oauth_refresh_failed' });
        }
        throw e;
      }
      const access = typeof res.access_token === 'string' ? res.access_token : '';
      if (!access) throw new InflowFetchError('oauth_refresh_failed: the provider returned no access token', { code: 'oauth_refresh_failed' });
      const refresh = typeof res.refresh_token === 'string' && res.refresh_token !== '' ? res.refresh_token : tokens.refresh_token;
      const expiresAt = this.#expiry(res.expires_in);
      const now = await this.#reload(tx, ws, connectionId); // the row as it is now (locked), not as it was before the provider call
      if (now.tokens?.refresh_token !== tokens.refresh_token) return this.#superseded(now);
      await this.vault.put(tx, ws, oauthSecretName(connectionId), JSON.stringify({ access_token: access, refresh_token: refresh, expires_at: expiresAt } satisfies StoredTokens));
      await tx
        .updateTable('inflow_connections')
        .set({ oauth: JSON.stringify({ ...now.meta, connected: true, expiresAt }) })
        .where('workspace_id', '=', ws)
        .where('id', '=', connectionId)
        .execute();
      return { token: access, revoked: false };
    });
    if (out.revoked) throw this.#revoked();
    return out.token;
  }

  /** The stored access token as is: no refresh, no provider call (for error-path scrubbing). Null when there is none. */
  async peekAccessToken(ws: string, connectionId: string): Promise<string | null> {
    const cur = await this.db.withWorker(ws, reqId(), (tx) => this.#load(tx, ws, connectionId));
    return cur.tokens?.access_token ?? null;
  }

  // --- internals -------------------------------------------------------------------------------------------------

  #provider(key: string): OAuthProvider | undefined {
    return oauthProvider(key, this.env);
  }

  #builder(): string {
    return this.env.BUILDER_URL.replace(/\/+$/, '');
  }

  #redirectUri(p: OAuthProvider): string {
    return `${this.env.PLATFORM_PUBLIC_URL.replace(/\/+$/, '')}/v1/inflow/oauth/${p.key}/callback`;
  }

  #expiry(expiresIn: unknown): string {
    const s = typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 ? Math.min(expiresIn, MAX_EXPIRES_IN_SECONDS) : DEFAULT_EXPIRES_IN_SECONDS;
    return new Date(Date.now() + s * 1000).toISOString();
  }

  /** Takes the per-connection advisory lock that serialises refresh, callback store and `start` (released at commit). */
  async #lock(tx: Transaction<DB>, connectionId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`inflow_oauth:${connectionId}`}::text, 0))`.execute(tx);
  }

  /** `#load` after locking the row (`FOR UPDATE`), so what is read cannot change before this transaction ends. */
  async #reload(tx: Transaction<DB>, ws: string, connectionId: string): Promise<{ found: boolean; connected: boolean; meta: OAuthMeta; tokens: StoredTokens | null }> {
    await tx.selectFrom('inflow_connections').select('id').where('workspace_id', '=', ws).where('id', '=', connectionId).forUpdate().execute();
    return this.#load(tx, ws, connectionId);
  }

  /** Our refresh lost to a reconnect: use the new grant's token when usable, else ask the caller to retry. */
  #superseded(now: { connected: boolean; tokens: StoredTokens | null }): { token: string; revoked: false } {
    if (now.tokens && now.connected && isFresh(now.tokens)) return { token: now.tokens.access_token, revoked: false };
    throw new InflowFetchError('oauth_refresh_busy: the connection was reconnected during a refresh; retry', { retryable: true, code: 'oauth_refresh_busy' });
  }

  #revoked(): InflowFetchError {
    return new InflowFetchError('oauth_revoked: the provider no longer accepts this connection; reconnect it', { code: 'oauth_revoked' });
  }

  #assertUsable(c: { found: boolean; connected: boolean; tokens: StoredTokens | null }): void {
    if (!c.found || !c.tokens) throw new InflowFetchError('oauth_not_connected: the connection is not connected', { code: 'oauth_not_connected' });
    if (!c.connected) throw this.#revoked(); // tokens exist but the flag was cleared: the provider revoked the grant
  }

  async #load(tx: Transaction<DB>, ws: string, connectionId: string): Promise<{ found: boolean; connected: boolean; meta: OAuthMeta; tokens: StoredTokens | null }> {
    const row = await tx.selectFrom('inflow_connections').select('oauth').where('workspace_id', '=', ws).where('id', '=', connectionId).executeTakeFirst();
    if (!row) return { found: false, connected: false, meta: {}, tokens: null };
    const meta = asMeta(row.oauth);
    return { found: true, connected: meta.connected === true, meta, tokens: parseTokens(await this.vault.get(tx, ws, oauthSecretName(connectionId))) };
  }

  /** The token endpoint, form-encoded, through `InflowHttp` (SSRF guard, limits). Error text is scrubbed of the client secret and `secrets`. */
  async #tokenCall(p: OAuthProvider, ws: string, connectionId: string, params: Record<string, string>, secrets: string[], timeoutMs?: number): Promise<TokenResponse> {
    const conn: ConnectionRuntime = { id: connectionId, workspaceId: ws, connectorKey: p.connectorKey, config: {}, getSecret: async () => null, getAccessToken: async () => null };
    const needles = [p.clientSecret, ...secrets].flatMap((s) => secretNeedles(s));
    try {
      const res = await this.http.request(conn, {
        url: p.tokenUrl,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...params, client_id: p.clientId, client_secret: p.clientSecret }).toString(),
        auth: 'none',
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      return (res.json !== null && typeof res.json === 'object' ? res.json : {}) as TokenResponse;
    } catch (e) {
      if (e instanceof InflowFetchError) {
        // the provider's structured error (`{"error":"invalid_grant"}`), read from the body before scrubbing
        const code = e.status === 400 && oauthErrorOf(e.body ?? e.message) === 'invalid_grant' ? 'invalid_grant' : e.code;
        throw new InflowFetchError(scrubSecret(e.message, needles), { retryable: e.retryable, status: e.status, retryAfterSec: e.retryAfterSec, code }); // `body` is deliberately dropped
      }
      throw e;
    }
  }

  /** Whether `userId` is an active member of `ws` holding `manage_inflow`. */
  async #mayManage(tx: Transaction<DB>, ws: string, userId: string): Promise<boolean> {
    const m = await tx
      .selectFrom('workspace_members')
      .select(['role', 'role_keys'])
      .where('workspace_id', '=', ws)
      .where('user_id', '=', userId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!m) return false;
    const keys = [m.role, ...(m.role_keys ?? [])];
    const roles = await sql<{ key: string; permissions: PermissionKey[] }>`
      select key, permissions from public.workspace_roles where workspace_id = ${ws}::uuid and key = any(${keys}::text[])`.execute(tx);
    const held = resolvePermissions({ userId, role: m.role as BaseRole, roleKeys: m.role_keys ?? [], status: 'active' }, roles.rows);
    return held.includes('manage_inflow');
  }
}
