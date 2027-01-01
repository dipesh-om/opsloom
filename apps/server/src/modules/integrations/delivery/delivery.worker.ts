import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { isUuid, type QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { type JobContext, QueueConsumer, type QueueHandler } from '../../jobs/consumer.decorator';
import type { FinishRetry } from '../../jobs/finish-retry';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import { CHANNEL_SENDER } from '../channels/sender.port';
import { type ChannelSender, isWorkspaceSender, type SendResult, type SenderChannel } from '../channels/sender.types';
import { DELIVER_KIND } from './delivery.service';

interface Prepared extends PreparedBase {
  workspaceId: string;
  deliveryId: string;
  channel: SenderChannel;
  to: string;
  subject: string | null;
  body: string;
}

type Tx = Transaction<DB>;
/** Short, generic and free of the recipient, the body and the provider's text (which can quote either). */
const NOTE: Record<string, string> = {
  invalid_message: 'the message was refused as malformed',
  unsupported_channel: 'no sender is configured for this channel',
  not_configured: 'the channel is not configured',
  provider_error: 'the provider did not accept the message',
};

/**
 * The `channel.deliver {deliveryId}` job (`wb_platform`, three-phase: the send is never inside a database transaction).
 * prepare marks the delivery `sending` and counts the attempt; perform sends with the job's idempotency key (identical on
 * every attempt, so a sender that dedupes sends once); finish records `sent`, or `retrying` for a retryable failure (the
 * platform backoff applies, `max_attempts` ends in `onDead`), or `failed` for a permanent one. A finished delivery has its
 * message erased in the same statement.
 */
@Injectable()
@QueueConsumer('wb_platform', { kinds: [DELIVER_KIND] })
export class DeliveryWorker implements QueueHandler<Prepared, SendResult> {
  constructor(@Inject(CHANNEL_SENDER) private readonly sender: ChannelSender) {}

  async prepare(tx: Tx, msg: QueueMessage): Promise<Prepared | null> {
    const id = (msg.payload as { deliveryId?: unknown } | null)?.deliveryId;
    if (typeof id !== 'string' || !isUuid(id)) throw new PlatformError('validation_failed', 'Invalid channel.deliver payload');
    const row = await tx.selectFrom('notification_deliveries').select(['channel', 'status', 'message']).where('workspace_id', '=', msg.workspaceId).where('id', '=', id).forUpdate().executeTakeFirst();
    // gone (workspace purge), or already finished (a redelivery after the outcome was recorded): nothing to send
    if (!row || row.message === null || (row.status !== 'queued' && row.status !== 'retrying' && row.status !== 'sending')) return null;
    await tx.updateTable('notification_deliveries').set((eb) => ({ status: 'sending', attempts: eb('attempts', '+', 1) })).where('workspace_id', '=', msg.workspaceId).where('id', '=', id).execute();
    const m = row.message as { to: string; subject: string | null; body: string };
    return { requestHash: createHash('sha256').update(`${DELIVER_KIND}:${id}`).digest('hex'), idempotent: true, workspaceId: msg.workspaceId, deliveryId: id, channel: row.channel as SenderChannel, to: m.to, subject: m.subject, body: m.body };
  }

  async perform(p: Prepared, ctx: PerformContext): Promise<SendResult> {
    try {
      const message = { channel: p.channel, to: p.to, subject: p.subject ?? undefined, body: p.body, idempotencyKey: ctx.idempotencyKey };
      // the workspace comes from the job message itself (never from ambient context): its own relay when it has one, else the deployment's sender
      return await (isWorkspaceSender(this.sender) ? this.sender.sendFor(p.workspaceId, message) : this.sender.send(message));
    } catch {
      // the port promises not to throw; if an adapter does, it is treated as a transient provider failure (its text may quote the recipient)
      return { status: 'failed', code: 'provider_error', error: NOTE.provider_error!, retryable: true };
    }
  }

  async finish(tx: Tx, result: SendResult | Reconcile, msg: QueueMessage): Promise<unknown | FinishRetry> {
    const id = (msg.payload as { deliveryId: string }).deliveryId;
    const where = { ws: msg.workspaceId, id };
    // only an open delivery changes: a finished one has no message and a check ties that to its status
    const upd = (set: Record<string, unknown>) => tx.updateTable('notification_deliveries').set(set).where('workspace_id', '=', where.ws).where('id', '=', where.id).where('status', 'in', ['queued', 'sending', 'retrying']).execute();
    if (isReconcile(result)) {
      await upd({ status: 'retrying', last_error_code: 'provider_error', last_error: 'the outcome of the last attempt is unknown' });
      return { retryInSeconds: 0 } satisfies FinishRetry;
    }
    await this.#recordTest(tx, where.ws, id, result);
    if (result.status === 'sent') {
      await upd({ status: 'sent', provider_message_id: result.providerMessageId.slice(0, 200), last_error_code: null, last_error: null, message: null, finished_at: new Date() });
      return { sent: true };
    }
    const note = NOTE[result.code] ?? NOTE.provider_error!;
    if (result.retryable) {
      await upd({ status: 'retrying', last_error_code: result.code, last_error: note });
      return { retryInSeconds: 0 } satisfies FinishRetry;
    }
    await upd({ status: 'failed', last_error_code: result.code, last_error: note, message: null, finished_at: new Date() });
    return { failed: result.code };
  }

  /**
   * A test mail (`purpose channel.test`) sent through a workspace's own relay records the outcome as `lastTest`: only the class
   * (ok, auth_failed, unreachable, rejected), never the transport's text. A workspace without a row has nothing to record. It is the outcome of the last attempt (a retried failure shows until the retry succeeds).
   */
  async #recordTest(tx: Tx, ws: string, deliveryId: string, result: SendResult): Promise<void> {
    // only what the relay answered (or failed to answer) is recorded: a failure that never reached the relay (a store or database error, a
    // malformed message) carries no class and leaves `lastTest` as it was
    const cls = result.status === 'sent' ? 'ok' : result.errorClass;
    if (cls === undefined) return;
    await sql`update public.workspace_email_settings set last_test_at = now(), last_test_class = ${cls}
      where workspace_id = ${ws}::uuid and exists (select 1 from public.notification_deliveries d where d.workspace_id = ${ws}::uuid and d.id = ${deliveryId}::uuid and d.purpose = 'channel.test')`.execute(tx);
  }

  /** Retries used up (or the job otherwise died): the delivery is `dead` and its message is erased. */
  async onDead(msg: QueueMessage, _error: string, ctx: JobContext): Promise<void> {
    const id = (msg.payload as { deliveryId?: unknown } | null)?.deliveryId;
    if (typeof id !== 'string' || !isUuid(id)) return;
    await ctx.tx
      .updateTable('notification_deliveries')
      .set({ status: 'dead', message: null, finished_at: new Date(), last_error_code: 'retries_exhausted', last_error: 'every attempt failed' })
      .where('workspace_id', '=', msg.workspaceId)
      .where('id', '=', id)
      .where('status', 'in', ['queued', 'sending', 'retrying'])
      .execute();
  }
}
