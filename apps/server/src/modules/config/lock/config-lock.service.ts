import { Injectable } from '@nestjs/common';
import { ConfigModeEnum, type ConfigLockDTO, type ConfigLockRequest, type ConfigUnlockRequest } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { Inject } from '@nestjs/common';
import { PlatformError } from '../../../common/errors';
import { getRequestContext, type TenantContext } from '../../../common/request-context';
import { ENV, type Env } from '../../../config/env';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { notifyWorkspaceAdmins } from '../../platform/break-glass-notify';
import { writeAuditEntry } from '../../workspace/audit.service';

/** The owner, with a signed-in session: no key, no break-glass session, no admin. Locking and unlocking are the workspace owner's decision. */
async function assertOwnerSession(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
  const userId = ctx.actor.userId;
  if (ctx.actor.apiKeyId || ctx.actor.kind !== 'user' || !userId || ctx.actor.breakGlass) throw new PlatformError('forbidden', 'Lock and unlock need a signed-in owner session');
  const row = await tx.selectFrom('workspace_members').select('role').where('workspace_id', '=', ctx.workspaceId).where('user_id', '=', userId).where('status', '=', 'active').where('role', '=', 'owner').forShare().executeTakeFirst();
  if (!row) throw new PlatformError('forbidden', 'Only the workspace owner can lock or unlock the configuration');
}

/** The stored state; an unknown mode or a missing row is an error, never "open". */
const stateOf = async (tx: Transaction<DB>, ws: string): Promise<ConfigLockDTO> => {
  const r = (await sql<{ mode: string; until: Date | null }>`select config_mode as mode, config_unlocked_until as until from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0];
  const mode = ConfigModeEnum.safeParse(r?.mode);
  if (!r || !mode.success) throw new PlatformError('internal', 'The workspace has no valid config mode');
  const open = r.until !== null && r.until.getTime() > Date.now();
  return { mode: mode.data, unlockedUntil: open ? r.until!.toISOString() : null };
};

/** Lock mode of config as code: `locked` workspaces change by apply only; an owner may open a time-boxed break-glass window, audited and announced. */
@Injectable()
export class ConfigLockService {
  constructor(
    private readonly db: DbService,
    @Inject(ENV) private readonly env: Pick<Env, 'PLATFORM_REQUIRE_AAL2'>,
  ) {}

  /** Opening a locked workspace is a break-glass: a second factor when the platform asks for one there (`PLATFORM_REQUIRE_AAL2`), as platform access does. */
  #assertMfa(): void {
    if (this.env.PLATFORM_REQUIRE_AAL2 && (getRequestContext().jwt?.aal ?? 'aal1') !== 'aal2') throw new PlatformError('mfa_required', 'A second factor is required to unlock the configuration');
  }

  async state(ctx: TenantContext): Promise<ConfigLockDTO> {
    return this.db.withTenant(ctx, (tx) => stateOf(tx, ctx.workspaceId));
  }

  /**
   * Sets the mode. Locking ends any unlock window; it waits for an apply in flight (the apply's own lock) and for writes in flight (their shared lock).
   * Opening a LOCKED workspace is an unlock without a time limit, so it is held to the same rules: a reason, a second factor, an audit entry {from, to, reason}, and the alert.
   */
  async setMode(ctx: TenantContext, req: ConfigLockRequest): Promise<ConfigLockDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      await sql`select pg_advisory_xact_lock(hashtext(${`wb.config:${ws}`}))`.execute(tx);
      await assertOwnerSession(tx, ctx);
      const from = (await stateOf(tx, ws)).mode;
      const opening = from === 'locked' && req.mode === 'open';
      if (opening) {
        this.#assertMfa();
        if (!req.reason) throw new PlatformError('validation_failed', 'A reason is needed to open a locked workspace', { field: 'reason' });
      }
      await sql`update public.workspaces set config_mode = ${req.mode}, config_unlocked_until = null where id = ${ws}::uuid`.execute(tx);
      await writeAuditEntry(tx, ctx, {
        action: 'config.lock',
        targetType: 'workspace',
        targetId: ws,
        data: opening ? { from, to: req.mode, reason: req.reason } : { from, to: req.mode },
      });
      if (opening) await this.#announce(tx, ws, "An owner opened this workspace's configuration for edits. Edits made now show up as drift.");
      return stateOf(tx, ws);
    });
  }

  async #announce(tx: Transaction<DB>, ws: string, body: string): Promise<void> {
    await notifyWorkspaceAdmins(tx, ws, { title: 'Configuration unlocked', body, link: `/workspaces/${ws}/settings`, includeOwnerOnly: false });
  }

  /** Break-glass: edits are allowed for `minutes`. Only a locked workspace has anything to unlock. The reason is audited, the owners are notified. */
  async unlock(ctx: TenantContext, req: ConfigUnlockRequest): Promise<ConfigLockDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      await sql`select pg_advisory_xact_lock(hashtext(${`wb.config:${ws}`}))`.execute(tx);
      await assertOwnerSession(tx, ctx);
      this.#assertMfa();
      const mode = (await sql<{ config_mode: string }>`select config_mode from public.workspaces where id = ${ws}::uuid for update`.execute(tx)).rows[0]?.config_mode;
      if (mode !== 'locked') throw new PlatformError('conflict', 'The workspace is not locked', { reason: 'not_locked' });
      const until = (await sql<{ u: Date }>`update public.workspaces set config_unlocked_until = now() + make_interval(mins => ${req.minutes}) where id = ${ws}::uuid returning config_unlocked_until u`.execute(tx)).rows[0]!.u;
      await writeAuditEntry(tx, ctx, { action: 'config.unlock', targetType: 'workspace', targetId: ws, data: { minutes: req.minutes, reason: req.reason, until: until.toISOString() } });
      await this.#announce(tx, ws, `An owner unlocked this workspace's configuration for ${req.minutes} minutes. Edits made now show up as drift.`);
      return stateOf(tx, ws);
    });
  }
}
