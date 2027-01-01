import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { scrubAuditData } from '../workspace/audit.service';

/** Only the request id is needed: the actor is the transaction's own `sub` claim (`auth.uid()` in the helper). */
export interface PlatformAuditCtx {
  requestId: string;
}

export interface PlatformAuditEntry {
  /** Stored as given in `platform_audit_log.action`; the workspace-side row gets `platform.` prefixed when absent. */
  action: string;
  targetType: string;
  targetId?: string | null;
  workspaceId?: string | null;
  reason?: string | null;
  data?: Record<string, unknown>;
  /** Coalesce key (for example the minute): rows with the same actor, action and key become one row with `data.count`. */
  coalesceKey?: string | null;
}

export interface AuditRow {
  action: string;
  targetType: string;
  targetId: string | null;
  workspaceId: string | null;
  reason: string | null;
  data: Record<string, unknown>;
  coalesceKey: string | null;
}

/** The helper's arguments for an entry: secret-like keys scrubbed at any depth, and no caller-supplied bucket or count. */
export function toAuditRow(e: PlatformAuditEntry): AuditRow {
  const data = scrubAuditData(e.data);
  delete data.bucket;
  delete data.count;
  return {
    action: e.action,
    targetType: e.targetType,
    targetId: e.targetId ?? null,
    workspaceId: e.workspaceId ?? null,
    reason: e.reason ?? null,
    data,
    coalesceKey: e.coalesceKey ?? null,
  };
}

/** The transaction must be `withPlatformWorker` for exactly `ws`: a workspace-side audit row never goes to another workspace. */
async function assertWorkerClaim(tx: Transaction<DB>, ws: string): Promise<void> {
  const res = await sql<{ claims: Record<string, unknown> | null }>`select nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb as claims`.execute(tx);
  const c = res.rows[0]?.claims;
  if (!c || c.role !== 'wb_worker' || c.wb_platform !== true || typeof c.workspace_id !== 'string' || c.workspace_id.toLowerCase() !== ws.toLowerCase()) {
    throw new PlatformError('internal', 'writeBoth: the transaction is not a platform worker transaction for this workspace');
  }
}

/**
 * The platform audit writer (02 §12.4). Both methods call `private.platform_audit`, which checks the caller (a platform
 * member, a `denied.platform.*` row, or a named worker action), snapshots the actor's email and the workspace slug, and
 * coalesces when a key is given. They run inside the caller's transaction, so a rollback drops the row with the effect.
 */
@Injectable()
export class PlatformAuditService {
  /** One `platform_audit_log` row; no workspace-side row. */
  write(tx: Transaction<DB>, ctx: PlatformAuditCtx, entry: PlatformAuditEntry): Promise<string> {
    return this.#insert(tx, ctx, toAuditRow(entry), false);
  }

  /**
   * A workspace-targeted action: one `platform_audit_log` row and one `audit_log` row (`platform.<action>`) of that workspace,
   * in the same statement. Needs a transaction with worker claims for `ws` (`DbService.withPlatformWorker`).
   */
  async writeBoth(tx: Transaction<DB>, ctx: PlatformAuditCtx, ws: string, entry: PlatformAuditEntry): Promise<string> {
    await assertWorkerClaim(tx, ws);
    return this.#insert(tx, ctx, { ...toAuditRow(entry), workspaceId: ws }, true);
  }

  async #insert(tx: Transaction<DB>, ctx: PlatformAuditCtx, r: AuditRow, workspaceRow: boolean): Promise<string> {
    const res = await sql<{ id: string }>`
      select private.platform_audit(${r.action}, ${r.targetType}, ${r.targetId}, ${r.workspaceId}::uuid, ${r.reason},
                                    ${JSON.stringify(r.data)}::jsonb, ${ctx.requestId}, ${r.coalesceKey}, ${workspaceRow}) as id`.execute(tx);
    return res.rows[0].id;
  }
}
