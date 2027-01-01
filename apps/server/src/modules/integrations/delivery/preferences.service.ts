import { Injectable } from '@nestjs/common';
import { isSecurityPurpose, type NotificationPreference, NotificationPreferencesPut, TemplateChannel, type UserNotificationPreferences, type UserNotificationPreferencesPut } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { assertPermission } from '../../tables/permission';
import { RateLimitService } from '../../ratelimit/ratelimit.service';
import { AuditService } from '../../workspace/audit.service';

type Tx = Transaction<DB>;
const BASE_ROLES = ['owner', 'admin', 'member'];
/** How many of a workspace's newest deliveries the purpose catalog looks at (`notification_deliveries_recent` serves the scan). */
const CATALOG_WINDOW = 1000;

/**
 * CE-I1: per-role notification preferences (which roles receive which purpose on which channel). Read and written with
 * `manage_integrations`; `NotificationDeliveryService.enqueue` consults them for a message addressed to a user.
 */
@Injectable()
export class NotificationPreferencesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  list(ctx: TenantContext): Promise<NotificationPreference[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const rows = await tx.selectFrom('notification_preferences').select(['role_key', 'purpose', 'channel', 'enabled']).where('workspace_id', '=', ctx.workspaceId).orderBy('role_key').orderBy('purpose').orderBy('channel').execute();
      return rows.map((r) => ({ roleKey: r.role_key, purpose: r.purpose, channel: r.channel as TemplateChannel, enabled: r.enabled }));
    });
  }

  /** Upserts each entry (`enabled: null` deletes it) in one transaction; an unknown role key is a 422 and nothing changes. */
  put(ctx: TenantContext, body: NotificationPreferencesPut): Promise<NotificationPreference[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const locked = body.preferences.find((p) => p.enabled === false && isSecurityPurpose(p.purpose));
      if (locked) {
        const message = `${locked.purpose} messages (one-time codes, login, verification, password reset) cannot be switched off`;
        throw new PlatformError('validation_failed', message, { issues: [{ path: ['purpose'], message }] });
      }
      const keys = [...new Set(body.preferences.map((p) => p.roleKey))];
      const custom = keys.filter((k) => !BASE_ROLES.includes(k));
      if (custom.length > 0) {
        const known = new Set((await tx.selectFrom('workspace_roles').select('key').where('workspace_id', '=', ctx.workspaceId).where('key', 'in', custom).execute()).map((r) => r.key));
        const bad = custom.find((k) => !known.has(k));
        if (bad) throw new PlatformError('validation_failed', `Unknown role ${bad}`, { issues: [{ path: ['roleKey'], message: `Unknown role ${bad}` }] });
      }
      for (const p of body.preferences) {
        if (p.enabled === null) {
          await tx.deleteFrom('notification_preferences').where('workspace_id', '=', ctx.workspaceId).where('role_key', '=', p.roleKey).where('purpose', '=', p.purpose).where('channel', '=', p.channel).execute();
        } else {
          const enabled = p.enabled;
          await tx
            .insertInto('notification_preferences')
            .values({ workspace_id: ctx.workspaceId, role_key: p.roleKey, purpose: p.purpose, channel: p.channel, enabled, updated_by: ctx.actor.userId })
            .onConflict((oc) => oc.columns(['workspace_id', 'role_key', 'purpose', 'channel']).doUpdateSet({ enabled, updated_by: ctx.actor.userId }))
            .execute();
        }
      }
      await this.audit.write(tx, ctx, { action: 'notification_preferences.updated', targetType: 'workspace', targetId: ctx.workspaceId, data: { entries: body.preferences.length } });
      const rows = await tx.selectFrom('notification_preferences').select(['role_key', 'purpose', 'channel', 'enabled']).where('workspace_id', '=', ctx.workspaceId).orderBy('role_key').orderBy('purpose').orderBy('channel').execute();
      return rows.map((r) => ({ roleKey: r.role_key, purpose: r.purpose, channel: r.channel as TemplateChannel, enabled: r.enabled }));
    });
  }

  /**
   * Whether `userId` should receive `purpose` on `channel`, inside the caller's transaction. Suppressed only when EVERY role
   * the user holds (base role and role keys, deduplicated) has a disabled row for it; a role with no row counts as enabled, so
   * one enabled or unlisted role keeps the message on. Security purposes are always allowed, and so is a user who is not a
   * member (the caller decides whom to message).
   */
  async allows(tx: Tx, ws: string, userId: string, purpose: string, channel: TemplateChannel): Promise<boolean> {
    return (await this.suppressedBy(tx, ws, userId, purpose, channel)) === null;
  }

  /** What suppresses the message: the member's own `user` opt-out, the `role` defaults, or nothing (`null`). */
  async suppressedBy(tx: Tx, ws: string, userId: string, purpose: string, channel: TemplateChannel): Promise<'user' | 'role' | null> {
    if (isSecurityPurpose(purpose)) return null;
    // SP1-06c: the member's own opt-out wins over the role defaults
    // (through a definer function: the table is own-rows-only for the caller, and the caller here may be a system send or another member)
    if ((await sql<{ muted: boolean }>`select private.user_notification_muted(${ws}::uuid, ${userId}::uuid, ${purpose}, ${channel}) as muted`.execute(tx)).rows[0]?.muted) return 'user';
    const m = await tx.selectFrom('workspace_members').select(['role', 'role_keys']).where('workspace_id', '=', ws).where('user_id', '=', userId).executeTakeFirst();
    if (!m) return null;
    const roles = [...new Set([m.role, ...m.role_keys])];
    const rows = await tx.selectFrom('notification_preferences').select(['role_key', 'enabled']).where('workspace_id', '=', ws).where('purpose', '=', purpose).where('channel', '=', channel).where('role_key', 'in', roles).execute();
    const off = new Set(rows.filter((r) => !r.enabled).map((r) => r.role_key));
    return roles.every((r) => off.has(r)) ? 'role' : null;
  }

  /** SP1-06c: the caller's own opt-outs (rows with `enabled: false`), any active member. */
  listMine(ctx: TenantContext): Promise<UserNotificationPreferences> {
    return this.db.withTenant(ctx, (tx) => this.#mine(tx, ctx));
  }

  /**
   * Sets the caller's own opt-outs: `enabled: false` stores one, `true`/`null` removes it (a member can only narrow what the
   * role defaults allow). A security purpose cannot be switched off (422). Only the caller's rows are ever read or written;
   * 30 changes per hour per caller.
   */
  async putMine(ctx: TenantContext, body: UserNotificationPreferencesPut): Promise<UserNotificationPreferences> {
    const me = this.#me(ctx);
    const locked = body.preferences.find((p) => p.enabled === false && isSecurityPurpose(p.purpose));
    if (locked) {
      const message = `${locked.purpose} messages (one-time codes, login, verification, password reset) cannot be switched off`;
      throw new PlatformError('validation_failed', message, { issues: [{ path: ['purpose'], message }] });
    }
    return this.db.withTenant(ctx, async (tx) => {
      const r = await this.limits.take(ctx.workspaceId, `route:user-notification-prefs:${me}`, { capacity: 30, refillPerMinute: 30 / 60 });
      if (!r.allowed) throw new PlatformError('rate_limited', 'Too many changes; try again later', { retryAfterSeconds: r.retryAfterSeconds });
      for (const p of body.preferences) {
        const q = tx.deleteFrom('notification_user_preferences').where('workspace_id', '=', ctx.workspaceId).where('user_id', '=', me).where('purpose', '=', p.purpose).where('channel', '=', p.channel);
        if (p.enabled === false) {
          await tx
            .insertInto('notification_user_preferences')
            .values({ workspace_id: ctx.workspaceId, user_id: me, purpose: p.purpose, channel: p.channel, enabled: false })
            .onConflict((oc) => oc.columns(['workspace_id', 'user_id', 'purpose', 'channel']).doUpdateSet({ enabled: false }))
            .execute();
        } else await q.execute();
      }
      await this.audit.write(tx, ctx, { action: 'notification_user_preferences.updated', targetType: 'user', targetId: me, data: { entries: body.preferences.length } });
      return this.#mine(tx, ctx);
    });
  }

  #me(ctx: TenantContext): string {
    if (!ctx.actor.userId) throw new PlatformError('forbidden', 'Notification preferences belong to a signed-in member');
    return ctx.actor.userId;
  }

  async #mine(tx: Tx, ctx: TenantContext): Promise<UserNotificationPreferences> {
    const me = this.#me(ctx);
    const rows = await tx.selectFrom('notification_user_preferences').select(['purpose', 'channel', 'enabled']).where('workspace_id', '=', ctx.workspaceId).where('user_id', '=', me).orderBy('purpose').orderBy('channel').execute();
    const preferences = rows.map((r) => ({ purpose: r.purpose, channel: r.channel as TemplateChannel, enabled: r.enabled }));
    // the purposes among this workspace's last CATALOG_WINDOW deliveries (purposes only, no content), plus any the caller already opted out of
    const recent = (
      await sql<{ purpose: string; channel: string }>`
        select distinct purpose, channel from (
          select purpose, channel from public.notification_deliveries where workspace_id = ${ctx.workspaceId}::uuid order by id desc limit ${CATALOG_WINDOW}
        ) d where purpose is not null`.execute(tx)
    ).rows;
    const byPurpose = new Map<string, Set<TemplateChannel>>();
    for (const r of [...recent, ...preferences]) {
      if (!r.purpose || isSecurityPurpose(r.purpose) || r.purpose === 'channel.test') continue;
      byPurpose.set(r.purpose, (byPurpose.get(r.purpose) ?? new Set()).add(r.channel as TemplateChannel));
    }
    const catalog = [...byPurpose].sort(([a], [b]) => a.localeCompare(b)).map(([purpose, channels]) => ({ purpose, channels: [...channels].sort() }));
    return { preferences, catalog };
  }
}
