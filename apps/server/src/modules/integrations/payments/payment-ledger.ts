import { Injectable } from '@nestjs/common';
import type { PaymentProvider } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { LedgerPoster } from '../../ledger/ledger-poster';

// CE-L5a: a captured Razorpay payment is posted to the workspace ledger, in the transaction that applies it.
//   - The amount is the PROVIDER's (a lookup of the payment link: `payments[]` of captured payments), never a webhook body.
//   - One entry per provider payment id (`pay:{connector}:{payment_id}`): a webhook, a reconcile result and a redelivery all
//     converge on the same entry, whatever the order. The entry moves the amount from the clearing account to the revenue account.
//   - The connector names the two accounts and the bucket (`payment_connectors.config.ledger`); a connector without them posts nothing.

export interface PaymentLedgerConfig {
  clearingAccount: string;
  revenueAccount: string;
  bucket: string;
}

/** One captured payment as the provider reports it. */
export interface CapturedPayment {
  id: string;
  amountMinor: number;
}

export const PAYMENT_ID_RE = /^[A-Za-z0-9_]{3,64}$/;
const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };

/** The ledger config of a connector's `config` column, or null when it has none (or an unusable one: nothing is posted). */
export function ledgerConfigOf(config: unknown): PaymentLedgerConfig | null {
  const l = (config as { ledger?: unknown } | null)?.ledger;
  if (typeof l !== 'object' || l === null) return null;
  const { clearingAccount, revenueAccount, bucket } = l as Record<string, unknown>;
  return typeof clearingAccount === 'string' && typeof revenueAccount === 'string' && typeof bucket === 'string' ? { clearingAccount, revenueAccount, bucket } : null;
}

export const paymentEntryKey = (connectorId: string, paymentId: string): string => `pay:${connectorId}:${paymentId}`;
export const refundEntryKey = (connectorId: string, refundId: string): string => `refund:${connectorId}:${refundId}`;
export const refundReversalKey = (connectorId: string, refundId: string): string => `refundfail:${connectorId}:${refundId}`;

/** What the ledger holds for one captured payment: where its money went (read back from the posted entry, not from today's config). */
export interface PostedPayment {
  entryId: string;
  amountMinor: number;
  requestId: string | null;
  clearingAccount: string;
  revenueAccount: string;
  bucket: string;
}

const refuse = (message: string): PlatformError => new PlatformError('invalid_config', message);

@Injectable()
export class PaymentLedger {
  constructor(private readonly poster: LedgerPoster) {}

  /**
   * What a connector may be configured with: two different ORDINARY accounts that exist, and a bucket that exists, is not archived
   * and may go negative (the clearing account is debited by the capture, and a bucket that forbids a negative balance would refuse it).
   */
  async validate(tx: Transaction<DB>, ws: string, cfg: PaymentLedgerConfig): Promise<void> {
    for (const [what, key] of [['clearing', cfg.clearingAccount], ['revenue', cfg.revenueAccount]] as const) {
      if (key.startsWith('@')) throw refuse(`The ${what} account must be an ordinary account, not a system account`);
    }
    if (cfg.clearingAccount === cfg.revenueAccount) throw refuse('The clearing and revenue accounts must differ');
    const accounts = await tx.selectFrom('ledger_accounts').select('key').where('workspace_id', '=', ws).where('key', 'in', [cfg.clearingAccount, cfg.revenueAccount]).execute();
    for (const [what, key] of [['clearing', cfg.clearingAccount], ['revenue', cfg.revenueAccount]] as const) {
      if (!accounts.some((a) => a.key === key)) throw refuse(`The ${what} ledger account does not exist`);
    }
    const bucket = await tx.selectFrom('ledger_buckets').select(['archived_at', 'allow_negative', 'currency']).where('workspace_id', '=', ws).where('key', '=', cfg.bucket).executeTakeFirst();
    if (!bucket) throw refuse('The ledger bucket does not exist');
    if (bucket.archived_at !== null) throw refuse('The ledger bucket is archived');
    if (!bucket.allow_negative) throw refuse('The ledger bucket must allow negative balances (the clearing account is debited)');
    if (bucket.currency !== 'INR') throw refuse('The ledger bucket must be in INR');
  }

  /** The posted entry of a captured payment, or null when none was posted. Refunds reverse exactly these lines. */
  async postedPayment(tx: Transaction<DB>, ws: string, connectorId: string, paymentId: string): Promise<PostedPayment | null> {
    const entry = await tx.selectFrom('ledger_entries').select(['id', 'source']).where('workspace_id', '=', ws).where('idempotency_key', '=', paymentEntryKey(connectorId, paymentId)).executeTakeFirst();
    if (!entry) return null;
    const lines = (
      await sql<{ account: string; bucket: string; amount: string }>`
        select a.key as account, b.key as bucket, l.amount_minor::text as amount from ledger_lines l
          join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
          join ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
         where l.workspace_id = ${ws}::uuid and l.entry_id = ${entry.id}::uuid`.execute(tx)
    ).rows;
    const credit = lines.find((l) => BigInt(l.amount) > 0n);
    const debit = lines.find((l) => BigInt(l.amount) < 0n);
    if (lines.length !== 2 || !credit || !debit || credit.bucket !== debit.bucket) return null; // not the shape this module posts
    const requestId = (entry.source as { requestId?: unknown } | null)?.requestId;
    return { entryId: entry.id, amountMinor: Number(credit.amount), requestId: typeof requestId === 'string' ? requestId : null, clearingAccount: debit.account, revenueAccount: credit.account, bucket: credit.bucket };
  }

  /**
   * Posts a provider refund: the refunded amount moves back from the revenue account to the clearing account the payment came
   * from, in the payment's own bucket. One entry per provider refund id (`refund:{connector}:{refund id}`), so a response, a webhook
   * and a retry converge on one entry. The entry is a `refund` entry (the no-negative rule does not stop money going back out).
   * Throws when the ledger refuses (the caller rolls its savepoint back and records it).
   */
  async postRefund(tx: Transaction<DB>, ctx: TenantContext, p: { connectorId: string; provider: PaymentProvider; requestId: string; paymentId: string; refundId: string; amountMinor: number; posted: PostedPayment }): Promise<{ replayed: boolean }> {
    const amount = String(p.amountMinor);
    const res = await this.poster.post(tx, ctx, {
      kind: 'refund',
      idempotencyKey: refundEntryKey(p.connectorId, p.refundId),
      lines: [
        { account: p.posted.revenueAccount, bucket: p.posted.bucket, amountMinor: `-${amount}` },
        { account: p.posted.clearingAccount, bucket: p.posted.bucket, amountMinor: amount },
      ],
      reason: 'Payment refunded',
      source: { provider: p.provider, connectorId: p.connectorId, requestId: p.requestId, paymentId: p.paymentId, refundId: p.refundId, paymentEntryId: p.posted.entryId },
      internal: { refund: true },
    });
    return { replayed: res.replayed };
  }

  /**
   * A refund the ledger took that the provider then reported as failed (a pending refund can fail): the exact negation of the
   * `refund:` entry, once (`refundfail:{connector}:{refund id}`). Throws when the entry is missing or the ledger refuses.
   */
  async reverseRefund(tx: Transaction<DB>, ctx: TenantContext, p: { connectorId: string; provider: PaymentProvider; requestId: string; paymentId: string; refundId: string }): Promise<{ replayed: boolean }> {
    const entry = await tx.selectFrom('ledger_entries').select('id').where('workspace_id', '=', ctx.workspaceId).where('idempotency_key', '=', refundEntryKey(p.connectorId, p.refundId)).executeTakeFirst();
    if (!entry) throw refuse('The refund is not in the ledger');
    const res = await this.poster.reverse(tx, ctx, {
      entryId: entry.id,
      idempotencyKey: refundReversalKey(p.connectorId, p.refundId),
      reason: 'Refund failed at the provider',
      source: { kind: 'refund_failed', provider: p.provider, connectorId: p.connectorId, requestId: p.requestId, paymentId: p.paymentId, refundId: p.refundId },
    });
    return { replayed: res.replayed };
  }

  /** What the ledger holds as refunded for one payment: the clearing-account credit of its `refund` entries net of their reversals. */
  async refundedMinor(tx: Transaction<DB>, ws: string, connectorId: string, paymentId: string, clearingAccount: string): Promise<number> {
    const [row] = (
      await sql<{ refunded: string }>`
        select coalesce(sum(l.amount_minor), 0)::text as refunded from ledger_entries e
          join ledger_lines l on l.workspace_id = e.workspace_id and l.entry_id = e.id
          join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
         where e.workspace_id = ${ws}::uuid and a.key = ${clearingAccount}
           and e.source ->> 'connectorId' = ${connectorId} and e.source ->> 'paymentId' = ${paymentId}
           and (e.kind = 'refund' or e.source ->> 'kind' = 'refund_failed')`.execute(tx)
    ).rows;
    return Number(row?.refunded ?? '0');
  }

  /**
   * PAY-GAP-7: a refund the PROVIDER reports for a captured payment that no refund row of ours knows (a dashboard refund). It is posted
   * through `postRefund` (one `refund:` entry per provider refund id: a replay, a second event and a concurrent delivery converge)
   * after three checks, each a refusal (the caller records it, nothing is posted): the payment is in the ledger and is THIS request's,
   * and the refunds of that payment already in the ledger plus this one do not exceed what it captured. A refund id already in the
   * ledger is a replay (same amount) whatever the cap says now.
   */
  async refundCaptured(tx: Transaction<DB>, ctx: TenantContext, p: { connectorId: string; provider: PaymentProvider; requestId: string; paymentId: string; refundId: string; amountMinor: number }): Promise<{ replayed: boolean }> {
    const ws = ctx.workspaceId;
    const have = await tx.selectFrom('ledger_entries').select('id').where('workspace_id', '=', ws).where('idempotency_key', '=', refundEntryKey(p.connectorId, p.refundId)).executeTakeFirst();
    if (have) {
      const [row] = (await sql<{ total: string }>`select coalesce(sum(amount_minor) filter (where amount_minor > 0), 0)::text as total from ledger_lines where workspace_id = ${ws}::uuid and entry_id = ${have.id}::uuid`.execute(tx)).rows;
      if (row?.total !== String(p.amountMinor)) throw refuse('A refund already posted to the ledger is reported with a different amount');
      return { replayed: true };
    }
    const posted = await this.postedPayment(tx, ws, p.connectorId, p.paymentId);
    // the capture may not be posted YET (its own webhook waits for reconcile after a transient failure): transient, the provider redelivers
    if (!posted) throw new PlatformError('queue_backpressure', 'The refunded payment is not in the ledger yet; retry later', { retryAfterSeconds: 60 });
    if (posted.requestId !== p.requestId) throw refuse('The payment belongs to another request');
    const refunded = await this.refundedMinor(tx, ws, p.connectorId, p.paymentId, posted.clearingAccount);
    if (refunded + p.amountMinor > posted.amountMinor) throw refuse('The refund would exceed the amount the payment captured');
    return this.postRefund(tx, ctx, { ...p, posted });
  }

  /** Posts every captured payment not yet posted; the listed payments must add up to the cumulative paid amount. Idempotent: a payment already posted (under any earlier config) is left alone. Throws when the ledger refuses. */
  async postCaptures(tx: Transaction<DB>, p: { ws: string; connectorId: string; provider: PaymentProvider; requestId: string; cfg: PaymentLedgerConfig; payments: readonly CapturedPayment[]; paidMinor: number }): Promise<number> {
    // the provider's captured payments must account for the whole cumulative paid amount: a request is never applied with money unposted
    const listed = p.payments.reduce((a, x) => a + x.amountMinor, 0);
    if (listed !== p.paidMinor) throw refuse('The captured payments do not add up to the amount the provider reports as paid');
    const ctx: TenantContext = { workspaceId: p.ws, requestId: `payment:${p.requestId}`, actor: SYSTEM_ACTOR };
    let posted = 0;
    for (const pay of [...p.payments].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const key = paymentEntryKey(p.connectorId, pay.id);
      const have = await tx.selectFrom('ledger_entries').select(['id', 'source']).where('workspace_id', '=', p.ws).where('idempotency_key', '=', key).executeTakeFirst();
      if (have) {
        // PAY-GAP-7 (5): the entry is this request's own (a second event id, a webhook then reconcile). A payment id posted for another
        // request, or by an entry that does not say, is never "already done": it would mark this request paid with no money of its own.
        if ((have.source as { requestId?: unknown } | null)?.requestId !== p.requestId) throw refuse('A payment already posted to the ledger belongs to another request');
        // a payment id is posted once, for the amount the provider reported; the same id with another amount is a conflict, not a replay
        const [row] = (await sql<{ total: string }>`select coalesce(sum(amount_minor) filter (where amount_minor > 0), 0)::text as total from ledger_lines where workspace_id = ${p.ws}::uuid and entry_id = ${have.id}::uuid`.execute(tx)).rows;
        if (row?.total !== String(pay.amountMinor)) throw refuse('A payment already posted to the ledger is reported with a different amount');
        continue;
      }
      await this.poster.post(tx, ctx, {
        idempotencyKey: key,
        lines: [
          { account: p.cfg.clearingAccount, bucket: p.cfg.bucket, amountMinor: String(-pay.amountMinor) },
          { account: p.cfg.revenueAccount, bucket: p.cfg.bucket, amountMinor: String(pay.amountMinor) },
        ],
        reason: 'Payment captured',
        source: { kind: 'payment', provider: p.provider, connectorId: p.connectorId, requestId: p.requestId, paymentId: pay.id },
      });
      posted++;
    }
    return posted;
  }
}
