import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { type ConnectorDTO, type ConnectorInput, ConnectorInputSchema, SECRET_NAME_RE } from '@wb/types';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { assertPermission } from '../tables/permission';
import { AuditService } from '../workspace/audit.service';
import { IntegrationsRepo, toConnector } from './integrations.repo';
import { SecretsService } from './secrets.service';

/** `PATCH /v1/connectors/:id` body: every field of `ConnectorInput`, all optional. */
export const ConnectorPatchSchema = ConnectorInputSchema.partial();
export type ConnectorPatch = z.output<typeof ConnectorPatchSchema>;

/** Track H: a payment pack's connector, its operations and its secret are managed only through `/payments/connectors`. */
export const packConflict = (): PlatformError => new PlatformError('conflict', 'This connector is managed by Payments and cannot be changed here');
const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');
const invalidUrl = (why: string): PlatformError => new PlatformError('invalid_url', `Invalid base URL: ${why}`);
const KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;
/** `422 validation_failed` for a value the table's CHECK would refuse (so it never surfaces as a 500). */
export function invalidField(path: string, message: string): PlatformError {
  return new PlatformError('validation_failed', 'Invalid request', { issues: [{ path: [path], message }] });
}
/** Connector and operation keys: a lowercase letter, then 1-40 lowercase letters, digits or underscores. */
export function assertKey(key: string): void {
  if (!KEY_RE.test(key)) throw invalidField('key', 'key must match ^[a-z][a-z0-9_]{1,40}$');
}
/** Characters a URL may not carry raw: whitespace, control characters (the URL parser would silently drop some) and backslashes. */
export const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f\\]/;

/**
 * The URL's origin when `raw` is an acceptable connector base URL, else `422 invalid_url`: lowercase `http://` or
 * `https://`, a host, no userinfo (credentials belong in the Vault, never in a URL), no whitespace or control characters.
 * The DB check (`connectors_base_url_check`) is a backstop for exactly these rules.
 */
export function validateBaseUrl(raw: string): string {
  if (UNSAFE_URL_CHARS.test(raw)) throw invalidUrl('whitespace and control characters are not allowed');
  if (!/^https?:\/\//.test(raw)) throw invalidUrl('it must start with http:// or https://');
  const authority = /^https?:\/\/([^/?#]*)/.exec(raw)?.[1] ?? '';
  if (authority === '' || authority.includes('@')) throw invalidUrl(authority === '' ? 'a host is required' : 'credentials in the URL are not allowed');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw invalidUrl('it is not a valid URL');
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.hostname === '') throw invalidUrl('a host is required');
  if (u.username !== '' || u.password !== '') throw invalidUrl('credentials in the URL are not allowed');
  return u.origin;
}

/** Header names that carry credentials: they belong in the secret (`authConfig`), never in stored headers. */
const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key']);
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** The header an `api_key_header` connector sends its secret in (lowercased), if `authConfig` names one. */
export function authHeaderOf(authConfig: unknown): string | null {
  const h = (authConfig as { header?: unknown } | null | undefined)?.header;
  return typeof h === 'string' && h !== '' ? h.toLowerCase() : null;
}

/**
 * Stored headers may not carry credentials (`authorization`, `proxy-authorization`, `cookie`, `x-api-key`, nor the
 * header `authConfig.header` names) and no name or string value may hold CR or LF. `422 validation_failed`.
 */
export function assertHeaders(field: string, headers: Record<string, unknown>, authHeader: string | null): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_RE.test(name)) throw invalidField(field, 'header names may only hold token characters');
    const lower = name.toLowerCase();
    if (CREDENTIAL_HEADERS.has(lower) || lower === authHeader) throw invalidField(field, `header ${name} carries credentials: set it with the connector secret`);
    if (typeof value === 'string' && /[\r\n]/.test(value)) throw invalidField(field, `header ${name} may not contain line breaks`);
  }
}

/** The name a `clientId` links to (`{secret: NAME}`, nothing else in the object), or null when it is not such a link. */
export function clientIdSecretName(clientId: unknown): string | null {
  if (clientId === null || typeof clientId !== 'object' || Array.isArray(clientId)) return null;
  const keys = Object.keys(clientId);
  const name = (clientId as { secret?: unknown }).secret;
  return keys.length === 1 && typeof name === 'string' && SECRET_NAME_RE.test(name) ? name : null;
}

/**
 * `oauth2_client_credentials` needs a `clientId` and an http(s) `tokenUrl` (no credentials in it); `scope` is optional text. `422 validation_failed`.
 * The `clientId` is text or a link to a named secret, `{secret: NAME}`, resolved at the call like the client secret.
 */
export function assertAuthConfig(authType: string, authConfig: Record<string, unknown>): void {
  if (authType !== 'oauth2_client_credentials') return;
  const { tokenUrl, clientId, scope } = authConfig;
  if (clientIdSecretName(clientId) === null && (typeof clientId !== 'string' || clientId.trim() === '')) throw invalidField('authConfig', 'clientId is required for oauth2_client_credentials: text or {secret: NAME}');
  if (typeof tokenUrl !== 'string') throw invalidField('authConfig', 'tokenUrl is required for oauth2_client_credentials');
  try {
    validateBaseUrl(tokenUrl);
  } catch {
    throw invalidField('authConfig', 'tokenUrl must be an http(s) URL without credentials');
  }
  if (scope !== undefined && typeof scope !== 'string') throw invalidField('authConfig', 'scope must be text');
}

/**
 * A `clientId` link (`{secret: NAME}`) reads a named secret, which is otherwise behind the config gate (`manage_workspace`), and the call sends its value to the
 * connector's token URL. So only config apply (it has passed that gate and uses the InTx methods) may set one. On the REST routes, which need only
 * `manage_integrations`, a link is refused, except the one the stored connector already holds with the same `tokenUrl` (an edit of another field sends it back
 * unchanged): a link can never be pointed at another token URL here. `422 validation_failed`.
 */
function assertNoClientIdLink(authConfig: Record<string, unknown>, stored: unknown): void {
  const link = clientIdSecretName(authConfig.clientId);
  if (link === null) return;
  const was = stored !== null && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  if (clientIdSecretName(was.clientId) !== link || was.tokenUrl !== authConfig.tokenUrl) {
    throw invalidField('authConfig', 'a clientId that links to a named secret can only be set by a config apply');
  }
}

/** Key, timeout, header and (when `checkUrl`) base URL checks (the table's CHECKs are a backstop); returns the base URL's origin. */
function assertConnector(c: ConnectorInput, checkUrl: boolean = true): string | null {
  assertKey(c.key);
  if (c.timeoutMs < 100 || c.timeoutMs > 30000) throw invalidField('timeoutMs', 'timeoutMs must be between 100 and 30000');
  assertHeaders('defaultHeaders', c.defaultHeaders, authHeaderOf(c.authConfig));
  assertAuthConfig(c.authType, c.authConfig);
  return checkUrl ? validateBaseUrl(c.baseUrl) : null;
}

/** The origin of a stored base URL, or null when it no longer passes `validateBaseUrl` (treated as a change). */
function storedOrigin(raw: string): string | null {
  try {
    return validateBaseUrl(raw);
  } catch {
    return null;
  }
}

/** Connectors (Track O Task 13): CRUD, the secret, audit. `manage_integrations` for every write; reads need membership. */
@Injectable()
export class ConnectorsService {
  constructor(
    private readonly db: DbService,
    private readonly repo: IntegrationsRepo,
    private readonly secrets: SecretsService,
    private readonly audit: AuditService,
  ) {}

  list(ctx: TenantContext): Promise<ConnectorDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const packs = await this.repo.packConnectorIds(tx, ctx.workspaceId);
      return (await this.repo.listConnectors(tx, ctx.workspaceId)).map((r) => ({ ...toConnector(r), managed: packs.has(r.id) }));
    });
  }

  get(ctx: TenantContext, id: string): Promise<ConnectorDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await this.repo.findConnector(tx, ctx.workspaceId, id);
      if (!row) throw notFound();
      return { ...toConnector(row), managed: await this.repo.isPackConnector(tx, ctx.workspaceId, id) };
    });
  }

  /** A taken key → 409 `duplicate_key`; a bad `baseUrl` → 422 `invalid_url`. */
  create(ctx: TenantContext, req: ConnectorInput): Promise<ConnectorDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      assertNoClientIdLink(req.authConfig, undefined);
      return this.createInTx(tx, ctx, req);
    });
  }

  /**
   * Transaction-composable `create` (config apply): NO permission check (the public `create` checks `manage_integrations`; a caller of this
   * helper must have checked it). The validation, the stored key (the one of `req`) and the audit entry are the public method's.
   */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, req: ConnectorInput): Promise<ConnectorDTO> {
    assertTxWorkspace(tx, ctx);
    assertConnector(req);
    const row = await this.repo.insertConnector(tx, ctx.workspaceId, req, ctx.actor.userId);
    await this.audit.write(tx, ctx, { action: 'connector.created', targetType: 'connector', targetId: row.id, data: { key: row.key, name: row.name, ...(row.enabled ? {} : { enabled: false }) } });
    return { ...toConnector(row), managed: false }; // only an ordinary connector can be made or patched here
  }

  /**
   * Changing the ORIGIN (scheme, host or port) of a connector that holds a secret deletes the secret (it must never be
   * sent to a host the owner did not give it to) and audits `connector.secret_cleared {reason: 'base_url_changed'}`;
   * a path-only change keeps it. The connector row is locked for the whole change.
   */
  patch(ctx: TenantContext, id: string, req: ConnectorPatch): Promise<ConnectorDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      if (req.authConfig !== undefined) assertNoClientIdLink(req.authConfig, (await this.repo.findConnector(tx, ctx.workspaceId, id))?.auth_config);
      return this.patchInTx(tx, ctx, id, req);
    });
  }

  /** Transaction-composable `patch` (config apply): NO permission check; everything else, the secret clearing included, is the public method's. */
  async patchInTx(tx: Transaction<DB>, ctx: TenantContext, id: string, req: ConnectorPatch): Promise<ConnectorDTO> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.repo.findConnector(tx, ctx.workspaceId, id, 'update');
    if (!cur) throw notFound();
    if (await this.repo.isPackConnector(tx, ctx.workspaceId, id)) throw packConflict();
    const next: ConnectorInput = { ...toConnector(cur), ...stripUndefined(req) };
    const newOrigin = assertConnector(next, req.baseUrl !== undefined);
    const oldOrigin = storedOrigin(cur.base_url);
    // a secret is only ever sent where and how its owner configured: a new origin or a new auth scheme drops it
    const reason =
      oldOrigin === null || (newOrigin !== null && newOrigin !== oldOrigin)
        ? 'base_url_changed'
        : next.authType !== cur.auth_type || !isDeepStrictEqual(next.authConfig, cur.auth_config)
          ? 'auth_changed'
          : null;
    if (cur.has_secret === true && reason !== null) {
      await this.secrets.clear(tx, ctx.workspaceId, id);
      await this.audit.write(tx, ctx, { action: 'connector.secret_cleared', targetType: 'connector', targetId: id, data: { reason } });
    }
    const row = await this.repo.updateConnector(tx, ctx.workspaceId, id, next);
    // SP-CB-02: switching a connector on or off is its own audit entry (who turned the integration off, and when)
    if (row.enabled !== cur.enabled) await this.audit.write(tx, ctx, { action: row.enabled ? 'connector.enabled' : 'connector.disabled', targetType: 'connector', targetId: id, data: { key: row.key } });
    await this.audit.write(tx, ctx, { action: 'connector.updated', targetType: 'connector', targetId: id, data: { key: row.key, fields: Object.keys(stripUndefined(req)) } });
    return { ...toConnector(row), managed: false };
  }

  /** The connector, its operations (FK cascade) and its Vault secret (trigger) go together. */
  delete(ctx: TenantContext, id: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      await this.deleteInTx(tx, ctx, id);
    });
  }

  /** Transaction-composable `delete` (config apply): NO permission check. */
  async deleteInTx(tx: Transaction<DB>, ctx: TenantContext, id: string): Promise<void> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.repo.findConnector(tx, ctx.workspaceId, id, 'update');
    if (!cur) throw notFound();
    if (await this.repo.isPackConnector(tx, ctx.workspaceId, id)) throw packConflict();
    await this.repo.deleteConnector(tx, ctx.workspaceId, id);
    await this.audit.write(tx, ctx, { action: 'connector.deleted', targetType: 'connector', targetId: id, data: { key: cur.key } });
  }

  /** `PUT /v1/connectors/:id/secret`. The value is never audited, logged or returned. */
  setSecret(ctx: TenantContext, id: string, secret: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      if (!(await this.repo.findConnector(tx, ctx.workspaceId, id, 'update'))) throw notFound();
      if (await this.repo.isPackConnector(tx, ctx.workspaceId, id)) throw packConflict();
      await this.secrets.set(tx, ctx.workspaceId, id, secret);
      await this.audit.write(tx, ctx, { action: 'connector.secret_set', targetType: 'connector', targetId: id });
    });
  }

  /** `DELETE /v1/connectors/:id/secret`: idempotent; only a real removal is audited. */
  clearSecret(ctx: TenantContext, id: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const cur = await this.repo.findConnector(tx, ctx.workspaceId, id, 'update');
      if (!cur) throw notFound();
      if (await this.repo.isPackConnector(tx, ctx.workspaceId, id)) throw packConflict();
      if (cur.has_secret !== true) return;
      await this.secrets.clear(tx, ctx.workspaceId, id);
      await this.audit.write(tx, ctx, { action: 'connector.secret_cleared', targetType: 'connector', targetId: id, data: { reason: 'cleared' } });
    });
  }
}

/** A patch with its `undefined` members removed (zod's `.partial()` output may carry them). */
function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
