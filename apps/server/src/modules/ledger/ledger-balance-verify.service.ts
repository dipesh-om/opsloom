import { Injectable } from '@nestjs/common';
import type { LedgerBalanceVerifyResult } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { assertPermission } from '../tables/permission';
import { writeAuditEntry } from '../workspace/audit.service';

/** The job kind (queue `wb_maintenance`, the heavy queue). */
export const LEDGER_VERIFY_KIND = 'ledger.balances.verify';
/** The audit action, written only when the cache had drifted. */
export const LEDGER_REBUILT_ACTION = 'ledger.balances.rebuilt';
const STATEMENT_TIMEOUT_MS = 120_000;

/** Once per workspace per UTC day, whichever caller gets there first. */
export const ledgerVerifyKey = (workspaceId: string, now: Date = new Date()): string => `${LEDGER_VERIFY_KIND}:${workspaceId}:${now.toISOString().slice(0, 10).replaceAll('-', '')}`;

/**
 * Enqueues today's verify for a workspace that has posted (it has a `ledger_counters` row), idempotently per workspace and UTC day
 * (`private.wb_enqueue_once`: a repeat inserts nothing). Runs in the caller's transaction. Returns whether a job was queued.
 */
export async function enqueueDailyLedgerVerify(tx: Transaction<DB>, workspaceId: string, now: Date = new Date()): Promise<boolean> {
  const has = await sql<{ one: number }>`select 1 as one from public.ledger_counters where workspace_id = ${workspaceId}::uuid`.execute(tx);
  if (has.rows.length === 0) return false;
  const r = await sql<{ id: string | null }>`
    select private.wb_enqueue_once(${workspaceId}::uuid, 'wb_maintenance', ${LEDGER_VERIFY_KIND}, ${ledgerVerifyKey(workspaceId, now)}, '{}'::jsonb, now()) as id`.execute(tx);
  return r.rows[0]?.id != null;
}

/**
 * PAY-GAP-4: verifies the `ledger_balances` cache against the lines and repairs it. The only TypeScript caller of
 * `private.ledger_rebuild_balances`, which refuses unless the session user is `wb_service` and the claims are empty: that is a
 * `withQueue` transaction, never a user's or a worker's. The SQL always rewrites the cache and returns the number of
 * (account, bucket) pairs that differed; it holds the workspace's posting lock for the duration, so posts wait.
 */
@Injectable()
export class LedgerBalanceVerifyService {
  constructor(private readonly db: DbService) {}

  /** Whether the workspace exists and is `active` (a suspended or deleting workspace is left alone). */
  async isActive(tx: Transaction<DB>, workspaceId: string): Promise<boolean> {
    const r = await sql<{ status: string }>`select status from public.workspaces where id = ${workspaceId}::uuid`.execute(tx);
    return r.rows[0]?.status === 'active';
  }

  /** Recomputes the cache of `workspaceId`; returns the drift count. Opens its own transaction (see the class comment). */
  async rebuild(workspaceId: string, requestId: string): Promise<number> {
    return this.db.withQueue(requestId, async (tx) => {
      await sql`select set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`.execute(tx);
      const r = await sql<{ n: number }>`select private.ledger_rebuild_balances(${workspaceId}::uuid) as n`.execute(tx);
      return r.rows[0]?.n ?? 0;
    });
  }

  /** The audit row, counts only (no amounts, no account or bucket keys). */
  async audit(tx: Transaction<DB>, ctx: TenantContext, drifted: number, trigger: 'job' | 'api'): Promise<void> {
    await writeAuditEntry(tx, ctx, { action: LEDGER_REBUILT_ACTION, targetType: 'workspace', targetId: ctx.workspaceId, data: { drifted, trigger } });
  }

  /** `POST balances/verify`: `ledger_manage_settings` (it blocks posting while it runs and rewrites the cache). Fails closed before the SQL runs. */
  async verifyAsAdmin(ctx: TenantContext): Promise<LedgerBalanceVerifyResult> {
    if (ctx.actor.kind !== 'user' || !ctx.actor.userId) throw new PlatformError('forbidden', 'The balance check is run by a signed-in user');
    if (ctx.actor.breakGlass) throw new PlatformError('break_glass_read_only', 'Break-glass access is read-only');
    await this.db.withTenant(ctx, (tx) => assertPermission(tx, ctx.workspaceId, 'ledger_manage_settings'));
    const drifted = await this.rebuild(ctx.workspaceId, `ledger-verify-${ctx.requestId}`);
    if (drifted > 0) await this.db.withTenant(ctx, (tx) => this.audit(tx, ctx, drifted, 'api'));
    return { drifted, repaired: drifted > 0 };
  }
}
