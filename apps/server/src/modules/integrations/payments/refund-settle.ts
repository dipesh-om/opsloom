import { Injectable } from '@nestjs/common';
import type { PaymentProvider } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { afterCommitMark, afterCommitRollbackTo } from '../../../db/after-commit';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { writeAuditEntry } from '../../workspace/audit.service';
import { insertPaymentEvent } from './payment-apply';
import { PaymentLedger, type PostedPayment } from './payment-ledger';
import { REFUND_NONE_GRACE_SECONDS, refundNeed } from './refund-reconcile.logic';
import { PaymentWriteBack } from './writeback';

// CE-L5c: what becomes of a refund row once the provider's account of it is known. One place, used by the reconcile job (and by the
// refund webhooks, CE-L5c-2), so a lookup, a webhook and a redelivery converge on the same row and the same ledger entries.
//   - Every move is GUARDED by the status the row must be in, under the row's lock, and counts the rows it moved: a slower twin
//     never writes over a row another call settled.
//   - The provider's report must be about THIS refund (same payment, same amount, and the provider refund id the row already has,
//     if it has one); anything else is recorded (`refund:mismatch:`) and the row is left holding its amount.
//   - The ledger is asked LAST, inside a savepoint: a refusal is recorded (`ledger_state = 'failed'`) and retried by the next reconcile
//     (the entry key is idempotent). A refund the provider later reports as failed gets its ledger entry reversed (`ledger_state = 'reversed'`).

const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
const SAVEPOINT = 'wb_refund_settle';

/** One refund as the provider lists it (`GET /payments/{id}/refunds`). `wbRefund` is OUR refund row id, sent as the receipt / a note. */
export interface ProviderRefund {
  id: string;
  paymentId: string;
  amountMinor: number;
  status: 'pending' | 'processed' | 'failed';
  wbRefund: string | null;
}

export type RefundAction =
  | { kind: 'report'; report: ProviderRefund }
  /** the provider has no such refund (long enough after the call): the row never moved money and releases its amount */
  | { kind: 'none' }
  /** the refund is settled at the provider; only the ledger is behind */
  | { kind: 'ledger' }
  /** the provider failed a refund the ledger already took */
  | { kind: 'reverse' };

export type RefundSettled = 'pending' | 'processed' | 'failed' | 'released' | 'ledger_posted' | 'ledger_failed' | 'reversed' | 'mismatch' | 'noop';

interface Cur {
  id: string;
  request_id: string;
  provider_payment_id: string;
  provider_refund_id: string | null;
  amount_minor: number;
  status: string;
  ledger_state: string;
}

@Injectable()
export class RefundSettler {
  constructor(
    private readonly ledger: PaymentLedger,
    private readonly writeBack: PaymentWriteBack,
  ) {}

  async settle(tx: Transaction<DB>, ws: string, connectorId: string, provider: PaymentProvider, refundId: string, action: RefundAction): Promise<RefundSettled> {
    const row = await tx
      .selectFrom('payment_refunds')
      .select(['id', 'request_id', 'provider_payment_id', 'provider_refund_id', 'amount_minor', 'status', 'ledger_state'])
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('id', '=', refundId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return 'noop';
    const cur: Cur = { ...row, amount_minor: Number(row.amount_minor) };
    const ctx: TenantContext = { workspaceId: ws, requestId: `refund:${cur.id}`, actor: SYSTEM_ACTOR };

    if (action.kind === 'none') {
      if (cur.provider_refund_id !== null) return 'noop';
      // the lookup was made without the lock: a call that resumed the row since (it touches updated_at) may still be landing
      return (await this.#move(tx, ws, cur.id, ['creating', 'unknown'], { status: 'failed' }, true, REFUND_NONE_GRACE_SECONDS)) === 1 ? 'released' : 'noop';
    }
    if (action.kind === 'ledger') return cur.status === 'pending' || cur.status === 'processed' ? this.#postLedger(tx, ctx, connectorId, provider, cur, cur.provider_refund_id) : 'noop';
    if (action.kind === 'reverse') return cur.status === 'failed' && cur.provider_refund_id !== null && cur.ledger_state === 'posted' ? this.#reverseLedger(tx, ctx, connectorId, provider, cur) : 'noop';

    const r = action.report;
    if (r.paymentId !== cur.provider_payment_id || r.amountMinor !== cur.amount_minor || (cur.provider_refund_id !== null && cur.provider_refund_id !== r.id)) {
      await insertPaymentEvent(tx, ws, connectorId, `refund:mismatch:${cur.id}`, cur.request_id, 'recorded', { source: 'reconcile', detail: 'refund_mismatch', refundId: cur.id });
      return 'mismatch';
    }
    if (r.status === 'failed') {
      if (cur.status === 'creating' || cur.status === 'unknown') {
        return (await this.#move(tx, ws, cur.id, ['creating', 'unknown'], { status: 'failed', provider_refund_id: r.id })) === 1 ? 'failed' : 'noop';
      }
      if (cur.status === 'pending') {
        if ((await this.#move(tx, ws, cur.id, ['pending'], { status: 'failed' })) !== 1) return 'noop';
        if (cur.ledger_state === 'posted') {
          // a refused reversal leaves the row (failed, posted): the next reconcile retries it
          await this.#reverseLedger(tx, ctx, connectorId, provider, { ...cur, status: 'failed' });
        }
        return 'failed';
      }
      return 'noop';
    }

    // the provider has the refund (pending or processed)
    if (cur.status === 'creating' || cur.status === 'unknown') {
      if ((await this.#move(tx, ws, cur.id, ['creating', 'unknown'], { status: r.status, provider_refund_id: r.id })) !== 1) return 'noop';
      await writeAuditEntry(tx, ctx, { action: 'payment.refund_settled', targetType: 'payment_request', targetId: cur.request_id, data: { connectorId, paymentId: cur.provider_payment_id, providerRefundId: r.id, refundId: cur.id, amountMinor: cur.amount_minor, status: r.status } });
    } else if (cur.status === 'failed' && cur.provider_refund_id === null) {
      // the row was released as "never sent" but the refund exists: money has left, the row holds it again and says so
      if ((await this.#move(tx, ws, cur.id, ['failed'], { status: r.status, provider_refund_id: r.id })) !== 1) return 'noop';
      await insertPaymentEvent(tx, ws, connectorId, `refund:revived:${cur.id}`, cur.request_id, 'recorded', { source: 'reconcile', detail: 'refund_found_after_release', refundId: cur.id });
      await writeAuditEntry(tx, ctx, { action: 'payment.refund_settled', targetType: 'payment_request', targetId: cur.request_id, data: { connectorId, paymentId: cur.provider_payment_id, providerRefundId: r.id, refundId: cur.id, amountMinor: cur.amount_minor, status: r.status, revived: true } });
    } else if (cur.status === 'pending' && r.status === 'processed') {
      if ((await this.#move(tx, ws, cur.id, ['pending'], { status: 'processed' })) !== 1) return 'noop';
    } else if (cur.status !== 'pending' && cur.status !== 'processed') {
      return 'noop';
    }
    const settled = { ...cur, status: r.status, provider_refund_id: r.id };
    if (settled.ledger_state === 'posted') return r.status;
    const res = await this.#postLedger(tx, ctx, connectorId, provider, settled, r.id);
    return res === 'ledger_failed' ? 'ledger_failed' : r.status;
  }

  /** Moves a row only from the given statuses (under its lock). A move that is not a success never touches a row that has a provider refund id when `noProviderId`. */
  async #move(tx: Transaction<DB>, ws: string, id: string, from: readonly string[], set: { status?: string; provider_refund_id?: string; ledger_state?: string }, noProviderId = false, idleSeconds = 0): Promise<number> {
    let q = tx.updateTable('payment_refunds').set({ ...set, updated_at: sql`now()` }).where('workspace_id', '=', ws).where('id', '=', id).where('status', 'in', [...from]);
    if (noProviderId) q = q.where('provider_refund_id', 'is', null);
    if (idleSeconds > 0) q = q.where('updated_at', '<=', sql<Date>`now() - make_interval(secs => ${idleSeconds})`);
    return Number((await q.executeTakeFirst()).numUpdatedRows);
  }

  async #postLedger(tx: Transaction<DB>, ctx: TenantContext, connectorId: string, provider: PaymentProvider, cur: Cur, providerRefundId: string | null): Promise<RefundSettled> {
    if (providerRefundId === null) return 'noop';
    await sql`savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
    const mark = afterCommitMark(tx);
    try {
      const posted: PostedPayment | null = await this.ledger.postedPayment(tx, ctx.workspaceId, connectorId, cur.provider_payment_id);
      if (!posted) throw new PlatformError('invalid_config', 'The payment is no longer in the ledger');
      await this.ledger.postRefund(tx, ctx, { connectorId, provider, requestId: cur.request_id, paymentId: cur.provider_payment_id, refundId: providerRefundId, amountMinor: cur.amount_minor, posted });
      await sql`release savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
    } catch (err) {
      if (!(err instanceof PlatformError)) throw err; // a transient database error is the job's to retry, not a refusal to record
      await sql`rollback to savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      await this.#move(tx, ctx.workspaceId, cur.id, ['pending', 'processed'], { ledger_state: 'failed' });
      return 'ledger_failed';
    }
    await this.#move(tx, ctx.workspaceId, cur.id, ['pending', 'processed'], { ledger_state: 'posted' });
    return 'ledger_posted';
  }

  async #reverseLedger(tx: Transaction<DB>, ctx: TenantContext, connectorId: string, provider: PaymentProvider, cur: Cur): Promise<RefundSettled> {
    if (cur.provider_refund_id === null) return 'noop';
    await sql`savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
    const mark = afterCommitMark(tx);
    try {
      await this.ledger.reverseRefund(tx, ctx, { connectorId, provider, requestId: cur.request_id, paymentId: cur.provider_payment_id, refundId: cur.provider_refund_id });
      await sql`release savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
    } catch (err) {
      if (!(err instanceof PlatformError)) throw err;
      await sql`rollback to savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      return 'ledger_failed';
    }
    await this.#move(tx, ctx.workspaceId, cur.id, ['failed'], { ledger_state: 'reversed' });
    return 'reversed';
  }

  /** A refund nobody could settle (past the horizon, or out of attempts): ONE event and one notice to the managers; the tick then leaves it. */
  async escalate(tx: Transaction<DB>, ws: string, connectorId: string, refundId: string, reason: 'horizon' | 'attempts_exhausted'): Promise<boolean> {
    const row = await tx
      .selectFrom('payment_refunds as f')
      .innerJoin('payment_requests as r', (j) => j.onRef('r.workspace_id', '=', 'f.workspace_id').onRef('r.connector_id', '=', 'f.connector_id').onRef('r.id', '=', 'f.request_id'))
      .select(['f.request_id as requestId', 'f.status as status', 'f.ledger_state as ledgerState', 'f.provider_refund_id as providerRefundId', 'r.table_id as tableId', 'r.row_id as rowId'])
      .where('f.workspace_id', '=', ws)
      .where('f.connector_id', '=', connectorId)
      .where('f.id', '=', refundId)
      .executeTakeFirst();
    if (!row) return false;
    // a row that was settled since (by the last look, a webhook or a person's retry) needs nobody
    if (refundNeed({ status: row.status, ledgerState: row.ledgerState, providerRefundId: row.providerRefundId }) === null) return false;
    const first = await insertPaymentEvent(tx, ws, connectorId, `refund:escalate:${refundId}`, row.requestId, 'recorded', { source: 'reconcile', detail: reason, refundId, status: row.status, ledgerState: row.ledgerState });
    if (first === null) return false;
    await this.writeBack.notify(tx, { workspaceId: ws, tableId: row.tableId, rowId: row.rowId }, 'A refund could not be confirmed', 'A refund could not be confirmed with the provider (or posted to the ledger). Check it in the provider dashboard; the platform has stopped trying.');
    return true;
  }
}
