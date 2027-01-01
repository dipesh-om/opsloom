import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type ConnectionTestResult,
  type InflowConnection,
  type InflowConnectionInput,
  type InflowConnectorManifest,
  validate,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { assertTxWorkspace } from '../../../common/assert-tx-workspace';
import { PlatformError } from '../../../common/errors';
import { secretNeedles, scrubSecret } from '../../../common/http/scrub';
import { type TenantContext, tryGetRequestContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { AuditService } from '../../workspace/audit.service';
import { InflowImportAccess } from '../csv/import-access';
import type { ConnectionRuntime } from '../registry/connector';
import { InflowRegistry } from '../registry/registry';
import { InflowHttp } from '../runtime/http';
import { connSecretName, InflowSecretStore } from './secret-store';

/** The columns of `inflow_connections` a DTO is built from. `secret_id` only ever becomes `hasSecret`. */
export interface ConnectionRow {
  id: string;
  workspace_id: string;
  connector_key: string;
  name: string;
  config: unknown;
  secret_id: string | null;
  oauth: unknown;
  status: string | null;
  last_tested_at: Date | string | null;
}

const COLUMNS = ['id', 'workspace_id', 'connector_key', 'name', 'config', 'secret_id', 'oauth', 'status', 'last_tested_at'] as const;

const iso = (v: Date | string | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

/** Only `{connected, expiresAt}` of the stored `oauth` object is public (H keeps its tokens in Vault, never here). */
function publicOauth(oauth: unknown): InflowConnection['oauth'] {
  if (oauth === null || typeof oauth !== 'object') return null;
  const o = oauth as { connected?: unknown; expiresAt?: unknown };
  return { connected: o.connected === true, expiresAt: typeof o.expiresAt === 'string' ? o.expiresAt : null };
}

export function toConnectionDTO(r: ConnectionRow): InflowConnection {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    connectorKey: r.connector_key,
    name: r.name,
    config: (r.config ?? {}) as Record<string, unknown>,
    hasSecret: r.secret_id !== null,
    oauth: publicOauth(r.oauth),
    status: r.status === 'ok' || r.status === 'error' ? r.status : 'untested',
    lastTestedAt: iso(r.last_tested_at),
  };
}

/** `configSchema` check (D13 typed contract); failures are `invalid_config` with `details.issues`. */
export function validateConnectionConfig(manifest: InflowConnectorManifest, config: unknown): void {
  const r = validate(manifest.configSchema, config);
  if (!r.ok) throw new PlatformError('invalid_config', 'The connection config is invalid.', { connectorKey: manifest.key, issues: r.issues });
}

/** `422 invalid_config` when the manifest declares a `secretPattern` the secret does not match. Never echoes the secret. */
export function checkSecretPattern(manifest: InflowConnectorManifest, secret: string): void {
  // Secrets under MIN_SECRET_LENGTH could not be scrubbed from messages (see `secretNeedles`), so they are refused.
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new PlatformError('invalid_config', `The secret must be at least ${MIN_SECRET_LENGTH} characters.`, { connectorKey: manifest.key });
  }
  if (manifest.secretPattern === undefined) return;
  if (!new RegExp(manifest.secretPattern).test(secret)) {
    throw new PlatformError('invalid_config', `The secret does not look like a ${manifest.name} credential.`, {
      connectorKey: manifest.key,
      pattern: manifest.secretPattern,
    });
  }
}

/** Same minimum as `secretNeedles`: shorter secrets are never scrubbed, so they are never stored. */
const MIN_SECRET_LENGTH = 4;

const originOf = (baseUrl: unknown): string | null => {
  if (typeof baseUrl !== 'string') return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl; // not parseable: compare as written
  }
};

/**
 * The origins the connection secret is sent to: `config.baseUrl`, and for `oauth2_client_credentials` also `config.tokenUrl`
 * (the client secret goes there in the token request).
 */
function credentialOrigins(config: Record<string, unknown>): string {
  const out = new Set<string>();
  const base = originOf(config.baseUrl);
  if (base !== null) out.add(base);
  if (config.auth === 'oauth2_client_credentials') {
    const token = originOf(config.tokenUrl);
    if (token !== null) out.add(token);
  }
  return [...out].sort().join('\n');
}

/** Whether the set of origins the secret goes to changed (scheme, host or port); a path-only change is not one. */
export function originChanged(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return credentialOrigins(before) !== credentialOrigins(after);
}

/** Removes the connection secret (and its usual encodings) from a test message; the result never leaves unscrubbed. */
export function scrubTestResult(r: ConnectionTestResult, secret: string | null, basicUsername: string | undefined): ConnectionTestResult {
  const needles = secretNeedles(secret, basicUsername === undefined ? {} : { basicUsername });
  return { ...r, message: scrubSecret(r.message, needles) };
}

/**
 * Inflow connections (Task 5): CRUD over `inflow_connections`, the write-only secret in Vault, and test connection.
 * `hasSecret` is `secret_id is not null`; the secret id and value never reach a response, a log line or an audit row.
 */
@Injectable()
export class InflowConnectionsService {
  /** H wires OAuth here: `getAccessToken` of every `ConnectionRuntime` delegates to it (null until then). */
  #accessTokens: ((ws: string, connectionId: string) => Promise<string | null>) | null = null;
  #peekTokens: ((ws: string, connectionId: string) => Promise<string | null>) | null = null;

  constructor(
    private readonly db: DbService,
    private readonly registry: InflowRegistry,
    private readonly vault: InflowSecretStore,
    private readonly audit: AuditService,
    private readonly importAccess: InflowImportAccess,
    private readonly http: InflowHttp,
  ) {}

  /** One provider only (H's); a second registration is `conflict` rather than a silent replacement. */
  useAccessTokenProvider(fn: (ws: string, connectionId: string) => Promise<string | null>, peek?: (ws: string, connectionId: string) => Promise<string | null>): void {
    if (this.#accessTokens) throw new PlatformError('conflict', 'An access token provider is already registered.');
    this.#accessTokens = fn;
    this.#peekTokens = peek ?? null;
  }

  /** `GET …/connections`: readable with `view_inflow_runs` or `manage_inflow`; `run_inflow_import` alone lists the CSV connections only. */
  async list(ctx: TenantContext): Promise<InflowConnection[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const mode = await this.importAccess.readMode(tx, ctx);
      let sel = tx.selectFrom('inflow_connections').select([...COLUMNS]).where('workspace_id', '=', ctx.workspaceId);
      if (mode === 'csv') sel = sel.where('connector_key', '=', 'csv');
      const rows = await sel
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      return rows.map((r) => toConnectionDTO(r as ConnectionRow));
    });
  }

  async create(ctx: TenantContext, input: InflowConnectionInput): Promise<InflowConnection> {
    return this.db.withTenant(ctx, (tx) => this.createInTx(tx, ctx, input));
  }

  /**
   * Transaction-composable `create` (config apply): NO permission check (the route asks for `manage_inflow`; a caller of this helper must have
   * checked it). The config check of the manifest and the audit entry are the public method's. `key` is the file key the connection is
   * stored under (config as code: the next export reads it back, so a later apply sees no rename); the public method stores none.
   */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, input: InflowConnectionInput, key?: string): Promise<InflowConnection> {
    assertTxWorkspace(tx, ctx);
    const manifest = this.#manifest(input.connectorKey);
    validateConnectionConfig(manifest, input.config);
    const row = await tx
      .insertInto('inflow_connections')
      .values({
        workspace_id: ctx.workspaceId,
        connector_key: input.connectorKey,
        name: input.name,
        config: JSON.stringify(input.config),
        created_by: ctx.actor.userId,
        ...(key !== undefined ? { key } : {}),
      })
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow();
    await this.audit.write(tx, ctx, {
      action: 'inflow_connection.created',
      targetType: 'inflow_connection',
      targetId: row.id,
      data: { connectorKey: input.connectorKey, name: input.name },
    });
    return toConnectionDTO(row as ConnectionRow);
  }

  /** PATCH: `name` and/or a whole new `config`. Another `baseUrl` origin clears the secret; any config change resets the test status. */
  async update(ctx: TenantContext, id: string, patch: { name?: string | undefined; config?: Record<string, unknown> | undefined }): Promise<InflowConnection> {
    return this.db.withTenant(ctx, (tx) => this.updateInTx(tx, ctx, id, patch));
  }

  /** Transaction-composable `update` (config apply): NO permission check. */
  async updateInTx(tx: Transaction<DB>, ctx: TenantContext, id: string, patch: { name?: string | undefined; config?: Record<string, unknown> | undefined }): Promise<InflowConnection> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.#load(tx, ctx.workspaceId, id, true);
    const changed: string[] = [];
    const set: { name?: string; config?: string; status?: null; last_tested_at?: null; secret_id?: null } = {};
    if (patch.name !== undefined && patch.name !== cur.name) {
      set.name = patch.name;
      changed.push('name');
    }
    let cleared = false;
    if (patch.config !== undefined) {
      validateConnectionConfig(this.#manifest(cur.connector_key), patch.config);
      set.config = JSON.stringify(patch.config);
      set.status = null;
      set.last_tested_at = null;
      changed.push('config');
      // OAuth state (`oauth`, the `oauth:<id>` Vault entry) is deliberately left alone on an origin change: H decides
      // whether a new origin invalidates an OAuth grant. Only the `conn:` secret is cleared here.
      if (cur.secret_id !== null && originChanged((cur.config ?? {}) as Record<string, unknown>, patch.config)) {
        await this.vault.delete(tx, ctx.workspaceId, connSecretName(id));
        set.secret_id = null;
        cleared = true;
      }
    }
    if (changed.length === 0) return toConnectionDTO(cur);
    const row = await tx
      .updateTable('inflow_connections')
      .set(set)
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', id)
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow();
    await this.audit.write(tx, ctx, { action: 'inflow_connection.updated', targetType: 'inflow_connection', targetId: id, data: { changed } });
    if (cleared) {
      await this.audit.write(tx, ctx, {
        action: 'inflow_secret.cleared',
        targetType: 'inflow_connection',
        targetId: id,
        data: { reason: 'base_url_changed' },
      });
    }
    return toConnectionDTO(row as ConnectionRow);
  }

  /** `409 connection_in_use` while a sync references it; removes the Vault secrets with the row. */
  async remove(ctx: TenantContext, id: string): Promise<void> {
    await this.db.withTenant(ctx, (tx) => this.removeInTx(tx, ctx, id));
  }

  /** Transaction-composable `remove` (config apply): NO permission check. */
  async removeInTx(tx: Transaction<DB>, ctx: TenantContext, id: string): Promise<void> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.#load(tx, ctx.workspaceId, id, true);
    const used = await tx.selectFrom('inflow_syncs').select('id').where('workspace_id', '=', ctx.workspaceId).where('connection_id', '=', id).limit(5).execute();
    if (used.length > 0) {
      throw new PlatformError('connection_in_use', 'Syncs still use this connection.', { syncIds: used.map((s) => s.id) });
    }
    await this.vault.delete(tx, ctx.workspaceId, connSecretName(id));
    await this.vault.delete(tx, ctx.workspaceId, `oauth:${id}`);
    await tx.deleteFrom('inflow_connections').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
    await this.audit.write(tx, ctx, {
      action: 'inflow_connection.deleted',
      targetType: 'inflow_connection',
      targetId: id,
      data: { connectorKey: cur.connector_key, name: cur.name },
    });
  }

  /** PUT …/secret: checks the manifest `secretPattern`, stores the value in Vault and records only the Vault id. */
  async setSecret(ctx: TenantContext, id: string, secret: string): Promise<void> {
    await this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#load(tx, ctx.workspaceId, id, true);
      checkSecretPattern(this.#manifest(cur.connector_key), secret);
      const secretId = await this.vault.put(tx, ctx.workspaceId, connSecretName(id), secret);
      await tx
        .updateTable('inflow_connections')
        .set({ secret_id: secretId })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .execute();
      await this.audit.write(tx, ctx, { action: 'inflow_secret.set', targetType: 'inflow_connection', targetId: id, data: { rotated: cur.secret_id !== null } });
    });
  }

  /**
   * POST …/test. Three steps so no transaction is open during the upstream call (Rev 7 H1): read the connection and
   * its secret, call `impl.test`, then store `status` and `last_tested_at` (not with `store: false`). Whatever the connector says or throws is
   * scrubbed of the secret before it is stored or returned.
   */
  async test(ctx: TenantContext, id: string, opts: { store?: boolean } = {}): Promise<ConnectionTestResult> {
    const { row, secret } = await this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#load(tx, ctx.workspaceId, id, true);
      return { row: cur, secret: cur.secret_id === null ? null : await this.vault.get(tx, ctx.workspaceId, connSecretName(id)) };
    });
    const impl = this.registry.get(row.connector_key);
    const config = (row.config ?? {}) as Record<string, unknown>;
    const tokens = new Set<string>(); // every access token the connector obtained: scrubbed like the secret
    const runtime: ConnectionRuntime = {
      id,
      workspaceId: ctx.workspaceId,
      connectorKey: row.connector_key,
      config,
      getSecret: async () => secret,
      getAccessToken: async () => {
        const token = this.#accessTokens ? await this.#accessTokens(ctx.workspaceId, id) : null;
        if (token) tokens.add(token);
        return token;
      },
    };
    const started = Date.now();
    let result: ConnectionTestResult;
    try {
      result = await impl.test({ connection: runtime, http: this.http });
    } catch (e) {
      result = { ok: false, status: null, message: e instanceof Error ? e.message : 'The connection test failed.', sampleCount: null, durationMs: Date.now() - started };
    }
    const username = typeof config.username === 'string' ? config.username : undefined;
    result = scrubTestResult(result, secret, username);
    for (const token of tokens) result = scrubTestResult(result, token, undefined);
    // `store: false` (`wb verify`): the outcome is returned and nothing is written, so a verify leaves the connection's status as it was
    if (opts.store === false) return result;
    // The upstream call ran without a transaction: a PATCH or a new secret may have landed meanwhile. The outcome then
    // describes a connection that no longer exists, so it is returned but not stored.
    await this.db.withTenant(ctx, async (tx) => {
      const now = await this.#load(tx, ctx.workspaceId, id, true).catch(() => null);
      if (!now || now.secret_id !== row.secret_id || JSON.stringify(now.config) !== JSON.stringify(row.config)) return;
      await tx
        .updateTable('inflow_connections')
        .set({ status: result.ok ? 'ok' : 'error', last_tested_at: sql<Date>`now()` })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .execute();
    });
    return result;
  }

  /**
   * A `ConnectionRuntime` for a connector. The secret is read on demand through its own short worker transaction, so a
   * connector can call `getSecret()` around an upstream request without holding `tx` (or any transaction) open.
   * Note: that read checks out a second pooled connection while `tx` may still be open. Call `getSecret()` only where no
   * transaction is open (the page worker does, in `perform`), never inside `tx`, or a busy pool can deadlock on itself.
   */
  async runtime(tx: Transaction<DB>, connectionId: string): Promise<ConnectionRuntime> {
    const r = await tx.selectFrom('inflow_connections').select(['id', 'workspace_id', 'connector_key', 'config']).where('id', '=', connectionId).executeTakeFirst();
    if (!r) throw new PlatformError('not_found', 'Not found');
    const ws = r.workspace_id;
    return {
      id: r.id,
      workspaceId: ws,
      connectorKey: r.connector_key,
      config: (r.config ?? {}) as Record<string, unknown>,
      getSecret: () => this.db.withWorker(ws, tryGetRequestContext()?.requestId ?? randomUUID(), (t) => this.vault.get(t, ws, connSecretName(r.id))),
      getAccessToken: async () => (this.#accessTokens ? this.#accessTokens(ws, r.id) : null),
      peekAccessToken: async () => (this.#peekTokens ? this.#peekTokens(ws, r.id) : null),
    };
  }

  #manifest(key: string): InflowConnectorManifest {
    try {
      return this.registry.get(key).manifest;
    } catch {
      throw new PlatformError('invalid_config', `Unknown connector "${key}".`, { connectorKey: key });
    }
  }

  async #load(tx: Transaction<DB>, ws: string, id: string, forUpdate: boolean): Promise<ConnectionRow> {
    let q = tx.selectFrom('inflow_connections').select([...COLUMNS]).where('workspace_id', '=', ws).where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    const r = await q.executeTakeFirst();
    if (!r) throw new PlatformError('not_found', 'Not found');
    return r as ConnectionRow;
  }
}
