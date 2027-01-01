import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { SecretBox } from '../../common/secrets/secret-box';
import { DbService } from '../../db/db.service';
import { PlatformAuditService } from '../platform/platform-audit.service';
import { SIGNING_SECRET_NAME, unpackSealed } from './api-key.signature';
import type { ApiKeyFailure, ApiKeyRow, ApiKeyStore, SignatureOutcome } from './api-key-auth.service';

interface LookupRow {
  id: string;
  workspace_id: string;
  name: string;
  key_hash: Buffer;
  scopes: string[];
  expires_at: Date | string;
  revoked_at: Date | string | null;
  workspace_status: string;
  require_signature: boolean;
  signing_secret_sealed: Buffer | null;
}

/**
 * The database side of the key check. Everything here runs before a tenant is known, so nothing opens a cross-tenant read:
 *  - `lookup` calls `private.api_key_lookup(prefix)`, a security-definer function that returns at most four candidate
 *    rows for one prefix (claims `{}`, `withQueue`); `wb_app` has no SELECT on `key_hash` otherwise;
 *  - `verifyAndRecord` decrypts the key's signing secret (envelope, AAD = workspace + key id), checks the HMAC and records the signature for replay refusal, after the key has authenticated;
 *  - `touch` writes `last_used_at` of one key under worker claims for that key's workspace (column-level UPDATE grant);
 *  - `recordFailure` writes one coalesced `denied.platform.apikey_auth` row through `private.platform_audit`, which accepts
 *    `denied.platform.*` rows from any caller as long as a coalesce key is given.
 */
@Injectable()
export class DbApiKeyStore implements ApiKeyStore {
  readonly #audit = new PlatformAuditService();

  constructor(
    private readonly db: DbService,
    private readonly box: SecretBox,
  ) {}

  async lookup(prefix: string): Promise<ApiKeyRow[]> {
    const rows = await this.db.withQueue(`apikey-lookup`, async (tx) => (await sql<LookupRow>`select * from private.api_key_lookup(${prefix})`.execute(tx)).rows);
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      name: r.name,
      keyHash: Buffer.from(r.key_hash),
      scopes: r.scopes,
      expiresAt: new Date(r.expires_at),
      revokedAt: r.revoked_at ? new Date(r.revoked_at) : null,
      workspaceStatus: r.workspace_status,
      requireSignature: r.require_signature,
      signingSealed: r.signing_secret_sealed ? Buffer.from(r.signing_secret_sealed) : null,
    }));
  }

  /**
   * One worker transaction for the key's workspace: opens the signing secret (the DEK is cached by `SecretBox`), runs `check`
   * on it, and only for a valid signature records `(key, signature)` under the primary key of `api_key_signatures`, so a
   * replay is refused across instances and restarts. Concurrent copies serialize on the unique index: exactly one inserts.
   * Expired rows of this key are pruned in the same transaction, so the table holds only the signatures of the window.
   */
  async verifyAndRecord(row: ApiKeyRow, requestId: string, signature: Buffer, expiresAt: Date, check: (secret: Buffer) => boolean): Promise<SignatureOutcome> {
    const sealed = row.signingSealed;
    if (!sealed) throw new Error('api key has no signing secret');
    return this.db.withWorker(row.workspaceId, requestId, async (tx) => {
      const secret = await this.box.openBytes(tx, row.workspaceId, SIGNING_SECRET_NAME, row.id, unpackSealed(sealed));
      let ok: boolean;
      try {
        ok = check(secret);
      } finally {
        secret.fill(0);
      }
      if (!ok) return 'invalid';
      await tx.deleteFrom('api_key_signatures').where('workspace_id', '=', row.workspaceId).where('key_id', '=', row.id).where('expires_at', '<', sql<Date>`now()`).execute();
      const inserted = await tx
        .insertInto('api_key_signatures')
        .values({ workspace_id: row.workspaceId, key_id: row.id, signature, expires_at: expiresAt })
        .onConflict((oc) => oc.doNothing())
        .returning('key_id')
        .execute();
      return inserted.length ? 'ok' : 'replayed';
    });
  }

  async touch(workspaceId: string, id: string, requestId: string): Promise<void> {
    await this.db.withWorker(workspaceId, requestId, async (tx) => {
      await tx.updateTable('api_keys').set({ last_used_at: sql`now()` }).where('workspace_id', '=', workspaceId).where('id', '=', id).where('revoked_at', 'is', null).execute();
    });
  }

  async recordFailure(f: ApiKeyFailure): Promise<void> {
    await this.db.withQueue(f.requestId, async (tx) => {
      await this.#audit.write(
        tx,
        { requestId: f.requestId },
        {
          action: 'denied.platform.apikey_auth',
          targetType: 'api_key',
          targetId: f.keyId,
          workspaceId: f.workspaceId,
          // never the key or its secret; the prefix only when it matched a real key
          data: { reason: f.reason, ...(f.prefix ? { prefix: f.prefix } : {}) },
          coalesceKey: f.coalesceKey,
        },
      );
    });
  }
}
