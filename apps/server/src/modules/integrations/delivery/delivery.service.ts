import { Injectable } from '@nestjs/common';
import { type DeliveryListQuery, type DeliveryPage, isUuid, type NotificationDelivery, type TemplateChannel, uuidv7 } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { JobsService } from '../../jobs/jobs.service';
import { assertPermission } from '../../tables/permission';
import { maskRecipient, validateMessage } from '../channels/sender.types';
import { NotificationTemplatesService } from '../templates/templates.service';
import { NotificationPreferencesService } from './preferences.service';

type Tx = Transaction<DB>;
export const DELIVER_KIND = 'channel.deliver';
const DEFAULT_LIMIT = 50;
const PURPOSE = /^[a-z][a-z0-9_.]{0,39}$/;

/** The message to send: a published template (rendered now, the version is recorded) or a literal subject and body. */
export type DeliveryContent =
  | { template: { key: string; locale?: string; variables?: Record<string, string | number | boolean> }; subject?: undefined; body?: undefined }
  | { template?: undefined; subject?: string; body: string };

export type DeliveryInput = DeliveryContent & {
  channel: TemplateChannel;
  to: string;
  /** What the message is for (`otp`, `workflow.notify`): a short lowercase label for filtering. */
  purpose?: string;
  /** The member this message is for: their roles' preferences (`notification_preferences`) can suppress it (`skipped`). Omit for a recipient that is not a member. */
  recipientUserId?: string;
  /** 1 to 200 characters. The same key twice queues once and returns the first delivery (a different channel, recipient, purpose or template key under the same key is a 409; a skipped delivery keeps no recipient, so its recipient is not compared). Keep it opaque. */
  idempotencyKey?: string;
};

interface DeliveryRow {
  id: string;
  channel: string;
  purpose: string | null;
  recipient_masked: string;
  template_key: string | null;
  template_locale: string | null;
  template_version: number | null;
  status: string;
  attempts: number;
  last_error_code: string | null;
  last_error: string | null;
  provider_message_id: string | null;
  created_at: Date | string;
  finished_at: Date | string | null;
}

const COLUMNS = ['id', 'channel', 'purpose', 'recipient_masked', 'template_key', 'template_locale', 'template_version', 'status', 'attempts', 'last_error_code', 'last_error', 'provider_message_id', 'created_at', 'finished_at'] as const;

const toDelivery = (r: DeliveryRow): NotificationDelivery => ({
  id: r.id,
  channel: r.channel as TemplateChannel,
  purpose: r.purpose,
  recipient: r.recipient_masked,
  templateKey: r.template_key,
  templateLocale: r.template_locale,
  templateVersion: r.template_version,
  status: r.status as NotificationDelivery['status'],
  attempts: r.attempts,
  errorCode: r.last_error_code,
  error: r.last_error,
  providerMessageId: r.provider_message_id,
  createdAt: new Date(r.created_at).toISOString(),
  finishedAt: r.finished_at === null ? null : new Date(r.finished_at).toISOString(),
});

const invalid = (path: string, message: string): PlatformError => new PlatformError('validation_failed', message, { issues: [{ path: [path], message }] });

/**
 * CE-I1: the delivery outbox. `enqueue` records a delivery and queues a `channel.deliver` job in the caller's own
 * transaction (so the message exists exactly when the caller's change commits); `DeliveryWorker` sends it through the
 * `CHANNEL_SENDER`, retries a retryable failure with the platform backoff and records every outcome here. While a delivery is
 * open the row holds the message (recipient, subject, body: it has to survive a restart to be retried); once it is `sent`,
 * `failed` or `dead` the message is erased and only the masked recipient and the outcome remain.
 *
 * Delivery is **at least once**: if the process dies or times out after the provider accepted the message but before the
 * outcome is recorded, the retry sends again with the same key. A sender that dedupes on the key (the log mock does, SMTP only
 * in memory) hides it; otherwise a recipient can get a message twice (an OTP twice). Finished rows are kept (masked recipient,
 * last 4 characters) with no retention job yet.
 */
@Injectable()
export class NotificationDeliveryService {
  constructor(
    private readonly db: DbService,
    private readonly jobs: JobsService,
    private readonly templates: NotificationTemplatesService,
    private readonly prefs: NotificationPreferencesService,
  ) {}

  /**
   * For in-app callers (the OTP flow, the notify emitter): it does not check a permission, the caller has authorised the send.
   * `tx` must be a tenant (or worker) transaction of `ws`. A bad recipient or message, an unknown template or a missing
   * variable fails here with a 4xx, before anything is queued.
   */
  async enqueue(tx: Tx, ctx: Pick<TenantContext, 'workspaceId' | 'actor'>, input: DeliveryInput): Promise<NotificationDelivery> {
    const ws = ctx.workspaceId;
    if (input.purpose !== undefined && !PURPOSE.test(input.purpose)) throw invalid('purpose', 'purpose must be a short lowercase label (letters, digits, _ and .)');
    if (input.recipientUserId !== undefined && !isUuid(input.recipientUserId)) throw invalid('recipientUserId', 'recipientUserId must be a user id');
    if (input.idempotencyKey !== undefined && (input.idempotencyKey.length < 1 || input.idempotencyKey.length > 200)) throw invalid('idempotencyKey', 'idempotencyKey must be 1 to 200 characters');
    if (input.idempotencyKey !== undefined) {
      const existing = await this.#byKey(tx, ws, input.idempotencyKey);
      if (existing) return this.#same(existing, input);
    }
    let subject: string | undefined;
    let body: string;
    let tpl: { key: string; locale: string; version: number } | null = null;
    if (input.template) {
      const r = await this.templates.renderByKeyIn(tx, ws, { key: input.template.key, channel: input.channel, locale: input.template.locale }, input.template.variables ?? {});
      subject = r.subject ?? undefined;
      body = r.body;
      tpl = { key: input.template.key, locale: r.locale, version: r.versionNo };
    } else {
      subject = input.subject;
      body = input.body;
    }
    const why = validateMessage({ channel: input.channel, to: input.to, subject, body, idempotencyKey: 'check' });
    if (why) throw invalid('message', why);

    const id = uuidv7();
    // a role preference, or the member's own opt-out, can switch this purpose off for the member: recorded as skipped, nothing is queued
    const skipReason = input.recipientUserId !== undefined && input.purpose !== undefined ? await this.prefs.suppressedBy(tx, ws, input.recipientUserId, input.purpose, input.channel) : null;
    const skip = skipReason !== null;
    const inserted = await tx
      .insertInto('notification_deliveries')
      .values({
        workspace_id: ws,
        id,
        channel: input.channel,
        purpose: input.purpose ?? null,
        recipient_masked: skip ? '***' : maskRecipient(input.to),
        template_key: tpl?.key ?? null,
        template_locale: tpl?.locale ?? null,
        template_version: tpl?.version ?? null,
        idempotency_key: input.idempotencyKey ?? null,
        ...(skip
          ? { status: 'skipped', message: null, finished_at: new Date(), last_error_code: 'preference_off', last_error: skipReason === 'user' ? 'switched off by the recipient' : 'switched off by a role preference' }
          : { message: JSON.stringify({ to: input.to, subject: subject ?? null, body }) }),
        created_by: ctx.actor.userId,
      })
      .onConflict((oc) => oc.columns(['workspace_id', 'idempotency_key']).where('idempotency_key', 'is not', null).doNothing())
      .returning(COLUMNS)
      .executeTakeFirst();
    if (!inserted) {
      // lost a race on the idempotency key: the other transaction's delivery is the answer
      const existing = await this.#byKey(tx, ws, input.idempotencyKey!);
      if (!existing) throw new PlatformError('conflict', 'Delivery could not be queued, try again');
      return this.#same(existing, input);
    }
    if (skip) return toDelivery(inserted);
    await this.jobs.enqueue(tx, { workspaceId: ws, kind: DELIVER_KIND, jobId: uuidv7(), idempotencyKey: `${DELIVER_KIND}:${id}`, depth: 0, rootRunId: null, payload: { deliveryId: id } });
    return toDelivery(inserted);
  }

  /** The delivery already stored under the key, or 409 when this call is a different message. */
  #same(existing: DeliveryRow, input: DeliveryInput): NotificationDelivery {
    const sameTemplate = (existing.template_key ?? null) === (input.template?.key ?? null);
    if (existing.channel !== input.channel || (existing.status !== 'skipped' && existing.recipient_masked !== maskRecipient(input.to)) || (existing.purpose ?? null) !== (input.purpose ?? null) || !sameTemplate) {
      throw new PlatformError('conflict', 'idempotencyKey was already used for a different message');
    }
    return toDelivery(existing);
  }

  #byKey(tx: Tx, ws: string, key: string): Promise<DeliveryRow | undefined> {
    return tx.selectFrom('notification_deliveries').select(COLUMNS).where('workspace_id', '=', ws).where('idempotency_key', '=', key).executeTakeFirst();
  }

  /** `manage_integrations`: the deliveries newest first, optionally one status or channel. */
  list(ctx: TenantContext, q: DeliveryListQuery): Promise<DeliveryPage> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      if (q.before !== undefined && !isUuid(q.before)) throw invalid('before', 'before must be a delivery id');
      const limit = q.limit ?? DEFAULT_LIMIT;
      let qb = tx.selectFrom('notification_deliveries').select(COLUMNS).where('workspace_id', '=', ctx.workspaceId);
      if (q.status) qb = qb.where('status', '=', q.status);
      if (q.channel) qb = qb.where('channel', '=', q.channel);
      if (q.before) qb = qb.where('id', '<', q.before);
      const rows = await qb.orderBy('id', 'desc').limit(limit).execute();
      return { items: rows.map(toDelivery), nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null };
    });
  }

  get(ctx: TenantContext, id: string): Promise<NotificationDelivery> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const row = isUuid(id) ? await tx.selectFrom('notification_deliveries').select(COLUMNS).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst() : undefined;
      if (!row) throw new PlatformError('not_found', 'Not found');
      return toDelivery(row);
    });
  }
}
