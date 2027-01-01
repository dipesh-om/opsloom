import { Injectable } from '@nestjs/common';
import { type ApiKeyDTO, type CreatedApiKeyDTO, type CreateApiKeyRequestSchema, type RevokeApiKeyRequest, type RotatedApiKeySigningSecretDTO, uuidv7 } from '@wb/types';
import { type Selectable, sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { ApiKeys, DB } from '../../db/schema.generated';
import { AuditService } from '../workspace/audit.service';
import { SecretBox } from '../../common/secrets/secret-box';
import { assertWorkspaceOwner, ensureMigrationPrincipal, lockMigrationGate, notifyOwnersAndAdmins } from '../migration/migration-support';
import { ApiKeyAuthService } from './api-key-auth.service';
import { generateApiKey } from './api-key.format';
import { generateSigningSecret, packSealed, SIGNING_SECRET_NAME } from './api-key.signature';

type Row = Omit<Selectable<ApiKeys>, 'key_hash' | 'signing_secret_sealed'>;
const COLUMNS = ['id', 'name', 'key_prefix', 'scopes', 'created_at', 'created_by', 'expires_at', 'last_used_at', 'revoked_at', 'revoked_reason', 'revoked_by', 'require_signature', 'signing_rotated_at'] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Active keys one workspace may hold (revoked and expired ones do not count). */
export const MAX_ACTIVE_API_KEYS = 50;

const iso = (d: Date | string): string => new Date(d).toISOString();

function toDto(r: Row, now = Date.now()): ApiKeyDTO {
  return {
    id: r.id,
    name: r.name,
    prefix: r.key_prefix,
    scopes: r.scopes as ApiKeyDTO['scopes'],
    status: r.revoked_at ? 'revoked' : new Date(r.expires_at).getTime() <= now ? 'expired' : 'active',
    createdAt: iso(r.created_at),
    createdBy: r.created_by,
    expiresAt: iso(r.expires_at),
    lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null,
    revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    revokedReason: r.revoked_reason,
    revokedBy: r.revoked_by,
    signing: r.signing_rotated_at ? (r.require_signature ? 'required' : 'optional') : 'off',
    signingRotatedAt: r.signing_rotated_at ? iso(r.signing_rotated_at) : null,
  };
}

/**
 * Active owner or admin of the workspace (not a permission): a key is a non-user actor that the access layer treats as
 * full access within its scopes, so minting one is a grant of its own and a custom role (which can hold any permission,
 * `manage_integrations` included) must never be able to hand out `rows:*` / `payments:ops`. Read as the signed-in user in
 * the transaction (membership rows are visible to members only); a suspended admin holds nothing.
 */
async function assertOwnerOrAdmin(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
  const userId = ctx.actor.userId;
  const row = userId
    ? await tx
        .selectFrom('workspace_members')
        .select('role')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('user_id', '=', userId)
        .where('status', '=', 'active')
        .where('role', 'in', ['owner', 'admin'])
        .executeTakeFirst()
    : undefined;
  if (!row) throw new PlatformError('forbidden', 'Only a workspace owner or admin can manage API keys');
}

/**
 * Admin side of per-client API keys (FF4). Every method (create, list, revoke) is for the workspace's active owners and
 * admins only, deny by default, checked inside the transaction as the signed-in user. The routes carry no `@ApiKeyScope`,
 * so a key can never create, list or revoke keys (no privilege escalation, no self-service rotation by a leaked key).
 * A workspace holds at most `MAX_ACTIVE_API_KEYS` active keys.
 */
@Injectable()
export class ApiKeysService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly auth: ApiKeyAuthService,
    private readonly box: SecretBox,
  ) {}

  /**
   * The full key is in the answer once; only its sha256 is stored. With `signing` other than `off` a signing secret is
   * generated too: it is in the answer once and stored only sealed (envelope encryption, AAD = workspace + key id), because
   * the HMAC check needs the secret itself and a hash would not do.
   */
  async create(ctx: TenantContext, body: z.output<typeof CreateApiKeyRequestSchema>): Promise<CreatedApiKeyDTO> {
    const env = process.env.NODE_ENV === 'production' ? 'live' : 'test';
    return this.db.withTenant(ctx, async (tx) => {
      await assertOwnerOrAdmin(tx, ctx);
      // CE-M1: the migration key is the one credential that can write with no side effects. Only the workspace owner may mint
      // it, it holds that one scope only (the request schema and a database check), and a workspace has at most one active.
      const isMigration = body.scopes.includes('migration:write');
      if (isMigration) {
        await assertWorkspaceOwner(tx, ctx);
        await lockMigrationGate(tx, ctx.workspaceId);
        if (body.scopes.length !== 1) throw new PlatformError('invalid_values', 'migration:write cannot be combined with other scopes');
        // an expired key still holds the one-live-key slot (the unique index cannot see the clock): retire it so a new one can be minted
        await tx.updateTable('api_keys').set({ revoked_at: sql<Date>`now()`, revoked_reason: 'expired', revoked_by: ctx.actor.userId }).where('workspace_id', '=', ctx.workspaceId).where('revoked_at', 'is', null).where('expires_at', '<=', sql<Date>`now()`).where(sql<boolean>`'migration:write' = any(scopes)`).execute();
        const live = await tx.selectFrom('api_keys').select('id').where('workspace_id', '=', ctx.workspaceId).where('revoked_at', 'is', null).where(sql<boolean>`'migration:write' = any(scopes)`).executeTakeFirst();
        if (live) throw new PlatformError('conflict', 'This workspace already has an active migration key; revoke it first');
        await ensureMigrationPrincipal(tx, ctx.workspaceId);
      }
      const active = await tx
        .selectFrom('api_keys')
        .select(sql<string>`count(*)`.as('n'))
        .where('workspace_id', '=', ctx.workspaceId)
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirstOrThrow();
      if (Number(active.n) >= MAX_ACTIVE_API_KEYS) throw new PlatformError('conflict', `A workspace can hold at most ${MAX_ACTIVE_API_KEYS} active API keys; revoke one first`);
      const generated = generateApiKey(env);
      const id = uuidv7(); // chosen here: the sealed secret is bound to it (AAD)
      const signingSecret = body.signing === 'off' ? null : generateSigningSecret();
      const sealed = signingSecret === null ? null : packSealed(await this.box.seal(tx, ctx.workspaceId, SIGNING_SECRET_NAME, id, signingSecret));
      const row = await tx
        .insertInto('api_keys')
        .values({
          id,
          require_signature: body.signing === 'required',
          signing_secret_sealed: sealed,
          signing_rotated_at: sealed ? sql<Date>`now()` : null,
          workspace_id: ctx.workspaceId,
          name: body.name,
          key_prefix: generated.prefix,
          key_hash: generated.hash,
          scopes: body.scopes,
          expires_at: sql<Date>`now() + make_interval(days => ${body.expiresInDays})`,
          created_by: ctx.actor.userId,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await this.audit.write(tx, ctx, {
        action: 'api_key.create',
        targetType: 'api_key',
        targetId: row.id,
        data: { name: row.name, prefix: row.key_prefix, scopes: row.scopes, expiresAt: iso(row.expires_at), signing: body.signing },
      });
      if (isMigration) await notifyOwnersAndAdmins(tx, ctx.workspaceId, 'Migration API key created', 'A key that writes data without triggering automation was created for this workspace.');
      return { ...toDto(row as Row), key: generated.key, signingSecret };
    });
  }

  /** Newest first. The hash is never selected (no grant), and the secret is not stored at all. */
  async list(ctx: TenantContext): Promise<ApiKeyDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertOwnerOrAdmin(tx, ctx);
      const rows = await tx.selectFrom('api_keys').select(COLUMNS).where('workspace_id', '=', ctx.workspaceId).orderBy('created_at', 'desc').orderBy('id', 'desc').execute();
      return rows.map((r) => toDto(r as Row));
    });
  }

  /**
   * Replaces the signing secret (or sets the first one, which makes a key without signing `optional`; `required` is fixed at
   * creation). The new secret is in the answer once. The old one stops working at once on this instance; other instances
   * hold the cached row for at most `API_KEY_CACHE_TTL_MS`, so it can verify there for up to that long. 404 unknown id, 409 revoked.
   */
  async rotateSigningSecret(ctx: TenantContext, id: string): Promise<RotatedApiKeySigningSecretDTO> {
    if (!UUID_RE.test(id)) throw new PlatformError('not_found', 'Not found');
    const result = await this.db.withTenant(ctx, async (tx) => {
      await assertOwnerOrAdmin(tx, ctx);
      const cur = await tx.selectFrom('api_keys').select(['revoked_at', 'scopes']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst();
      if (!cur) throw new PlatformError('not_found', 'Not found');
      if (cur.revoked_at) throw new PlatformError('conflict', 'The API key is revoked');
      if ((cur.scopes as string[]).includes('migration:write')) await assertWorkspaceOwner(tx, ctx);
      const signingSecret = generateSigningSecret();
      const sealed = packSealed(await this.box.seal(tx, ctx.workspaceId, SIGNING_SECRET_NAME, id, signingSecret));
      const row = await tx
        .updateTable('api_keys')
        .set({ signing_secret_sealed: sealed, signing_rotated_at: sql<Date>`now()` })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('revoked_at', 'is', null)
        .returning(COLUMNS)
        .executeTakeFirst();
      if (!row) throw new PlatformError('conflict', 'The API key is revoked');
      this.auth.evict(row.key_prefix);
      const dto = toDto(row as Row);
      await this.audit.write(tx, ctx, { action: 'api_key.signing_rotate', targetType: 'api_key', targetId: row.id, data: { name: row.name, prefix: row.key_prefix, signing: dto.signing } });
      return { ...dto, signingSecret };
    });
    this.auth.evict(result.prefix);
    return result;
  }

  /** Revokes for good (a revoked key can never be restored: the database refuses it). 404 unknown id, 409 already revoked. */
  async revoke(ctx: TenantContext, id: string, body: RevokeApiKeyRequest): Promise<ApiKeyDTO> {
    if (!UUID_RE.test(id)) throw new PlatformError('not_found', 'Not found');
    const result = await this.db.withTenant(ctx, async (tx) => {
      await assertOwnerOrAdmin(tx, ctx);
      const pre = await tx.selectFrom('api_keys').select('scopes').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst();
      // an in-flight import holds the shared gate lock: the revoke waits for it, and every later call then fails the gate
      if (pre && (pre.scopes as string[]).includes('migration:write')) await lockMigrationGate(tx, ctx.workspaceId);
      const row = await tx
        .updateTable('api_keys')
        .set({ revoked_at: sql<Date>`now()`, revoked_reason: body.reason, revoked_by: ctx.actor.userId })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('revoked_at', 'is', null)
        .returning(COLUMNS)
        .executeTakeFirst();
      if (!row) {
        const exists = await tx.selectFrom('api_keys').select('id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst();
        if (!exists) throw new PlatformError('not_found', 'Not found');
        throw new PlatformError('conflict', 'The API key is already revoked');
      }
      // evict before the commit too: a lookup racing the commit then misses the stale row in the cache as early as possible
      this.auth.evict(row.key_prefix);
      if ((row.scopes as string[]).includes('migration:write')) await notifyOwnersAndAdmins(tx, ctx.workspaceId, 'Migration API key revoked', 'The migration key of this workspace was revoked.');
      await this.audit.write(tx, ctx, { action: 'api_key.revoke', targetType: 'api_key', targetId: row.id, data: { name: row.name, prefix: row.key_prefix, reason: body.reason } });
      return toDto(row as Row);
    });
    // after the commit: the next request on this instance reads the revoked row; other instances converge within the cache window
    this.auth.evict(result.prefix);
    return result;
  }
}

