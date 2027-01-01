import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { PlatformError } from '../../../common/errors';
import type { NotificationDeliveryService } from './delivery.service';

/** Email recipients per job (rows x members is unbounded otherwise); the rest are listed in the result and get nothing. A per-workspace daily cap is a registered follow-up. */
export const EMAIL_RECIPIENT_CAP = 200;

/**
 * One email per recipient (the `notify` emitter and the `notify`/`escalate` timers share it), to her VERIFIED address
 * (`identity.users.email` through `private.member_verified_emails`; `profiles.email` is user-writable and never used), through
 * the delivery service. Role preferences for purpose `workflow.notify` can switch it off (recorded `skipped`, not counted). The
 * idempotency key is `<keyBase>:<userId>:email`, so a retry queues nothing twice. At most `EMAIL_RECIPIENT_CAP` recipients (the
 * rest are counted in `cappedCount`, the first 20 ids in `capped`). One bad address or refused message skips that person
 * (listed in `skipped`); it does not fail the job. Control characters (C0, C1, U+2028/2029) in the title become spaces.
 */
export async function sendEmails(
  tx: Transaction<DB>,
  delivery: NotificationDeliveryService,
  ws: string,
  keyBase: string,
  userIds: string[],
  title: string,
  body: string | null,
): Promise<Record<string, unknown>> {
  const emails = await sql<{ id: string; email: string | null }>`select user_id as id, email from private.member_verified_emails(${ws}::uuid, ${userIds}::uuid[])`.execute(tx);
  const addr = new Map(emails.rows.map((r) => [r.id, r.email]));
  const ctx = { workspaceId: ws, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } };
  const subject = title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  const sent: string[] = [];
  const skipped: string[] = [];
  const capped = userIds.slice(EMAIL_RECIPIENT_CAP);
  for (const userId of userIds.slice(0, EMAIL_RECIPIENT_CAP)) {
    const to = addr.get(userId);
    if (!to) {
      skipped.push(userId);
      continue;
    }
    try {
      await sql.raw('savepoint notify_mail').execute(tx);
      const d = await delivery.enqueue(tx, ctx, {
        channel: 'email',
        to,
        subject,
        body: body ?? subject,
        purpose: 'workflow.notify',
        recipientUserId: userId,
        idempotencyKey: `${keyBase}:${userId}:email`,
      });
      await sql.raw('release savepoint notify_mail').execute(tx);
      if (d.status !== 'skipped') sent.push(userId);
    } catch (err) {
      await sql.raw('rollback to savepoint notify_mail').execute(tx);
      await sql.raw('release savepoint notify_mail').execute(tx);
      if (!(err instanceof PlatformError) || !['validation_failed', 'conflict', 'invalid_values'].includes(err.code)) throw err;
      skipped.push(userId);
    }
  }
  return { userIds: sent, notified: sent.length, channel: 'email', skipped, capped: capped.slice(0, 20), cappedCount: capped.length };
}
