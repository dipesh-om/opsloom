import { Inject, Injectable } from '@nestjs/common';
import { type ChannelStatus, type NotificationDelivery } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { assertPermission } from '../../tables/permission';
import { RateLimitService } from '../../ratelimit/ratelimit.service';
import { AuditService } from '../../workspace/audit.service';
import { CHANNEL_SENDER } from '../channels/sender.port';
import type { ChannelSender, SenderChannel } from '../channels/sender.types';
import { NotificationDeliveryService } from './delivery.service';

const CHANNELS: readonly SenderChannel[] = ['email', 'sms', 'whatsapp'];
/** Phone-only accounts carry a placeholder address; there is nobody to mail. */
const PLACEHOLDER = /@phone\.invalid$/i;

/** The test send is a mail through the deployment's SMTP, so beyond the caller's own bucket (on the route) the workspace gets a small hourly budget. */
const WORKSPACE_TEST_BUCKET = { capacity: 20, refillPerMinute: 20 / 60 };

/**
 * SP1-06b: which channels can send, and a test message to the caller's own VERIFIED address. The status says only whether a channel is
 * set up and by which adapter: no host, address or credential is read out. The test goes through the ordinary delivery
 * outbox, so it shows up in the delivery log with the real outcome (and a failure shows its error there).
 */
@Injectable()
export class NotificationChannelsService {
  constructor(
    private readonly db: DbService,
    private readonly deliveries: NotificationDeliveryService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
    @Inject(CHANNEL_SENDER) private readonly sender: ChannelSender,
  ) {}

  /** `manage_integrations`. */
  status(ctx: TenantContext): Promise<ChannelStatus[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      return CHANNELS.map((channel) => {
        const configured = this.sender.supports(channel);
        return { channel, configured, adapter: configured ? (this.sender.adapter?.(channel) ?? null) : null };
      });
    });
  }

  /**
   * `manage_integrations`: queues a fixed test message to the caller's verified sign-in address (`private.auth_identity()`, the
   * identity record; `public.profiles.email` is user-writable and is never mailed). No verified address, or a phone-only
   * placeholder, is refused. This is THE test implementation: `POST .../email-settings/test` calls it too, so the buckets are shared and a
   * test through a workspace's own relay records `lastTest` (the worker does, with the error class only). Email only (a member has no phone on file here).
   */
  testSend(ctx: TenantContext): Promise<NotificationDelivery> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      // a workspace's own relay counts as configured; otherwise the deployment's sender must be
      const own = (await sql`select 1 from public.workspace_email_settings where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)).rows.length > 0;
      if (!own && !this.sender.supports('email')) throw new PlatformError('not_ready', 'Email is not configured on this deployment');
      const identity = ctx.actor.userId ? (await sql<{ email: string | null; confirmed: boolean | null }>`select email, confirmed from private.auth_identity()`.execute(tx)).rows[0] : undefined;
      const to = identity?.confirmed ? identity.email?.trim() : undefined;
      if (!to || PLACEHOLDER.test(to)) throw new PlatformError('validation_failed', 'Your account has no verified email address to send a test to');
      const budget = await this.limits.take(ctx.workspaceId, 'route:channel-test-ws', WORKSPACE_TEST_BUCKET);
      if (!budget.allowed) throw new PlatformError('rate_limited', 'Too many test messages from this workspace: try again later.', { retryAfterSeconds: budget.retryAfterSeconds });
      const delivery = await this.deliveries.enqueue(tx, ctx, {
        channel: 'email',
        to,
        subject: 'Test message from your workspace',
        body: 'This is a test message sent from the notification settings. If you can read it, email delivery works.',
        purpose: 'channel.test',
      });
      await this.audit.write(tx, ctx, { action: 'notification_channel.test_sent', targetType: 'notification_channel', targetId: 'email', data: { channel: 'email', deliveryId: delivery.id } });
      return delivery;
    });
  }
}
