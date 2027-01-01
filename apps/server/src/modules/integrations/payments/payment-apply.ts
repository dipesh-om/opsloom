import { Injectable, Logger } from '@nestjs/common';
import { type PaymentEventOutcome, type PaymentProvider, type PaymentStatus } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { afterCommitMark, afterCommitRollbackTo } from '../../../db/after-commit';
import type { DB } from '../../../db/schema.generated';
import { PlatformError } from '../../../common/errors';
import { PaymentLedger, type CapturedPayment, type PaymentLedgerConfig } from './payment-ledger';
import { applyStatus } from './status';
import { PaymentWriteBack, type WriteBackChain } from './writeback';

// Track H Tasks 7-8: the ONE apply path of a payment state, shared by the webhook receiver and the reconcile job, so a webhook and a
// reconcile result for the same state converge and can never double-apply.
//   The caller has the request row LOCKED (`for update`) and passes what it read. In order: the event row (the dedupe, unique on
//   (workspace, connector, event_key)), the pure monotonic decision (`applyStatus`), the guarded update (`status` = the status read
//   under the lock, cumulative paid amount only ever grows), the write-back in its savepoint (contained: a failure never loses the
//   event or the update; a companion event carries the detail). Outcome `applied` iff the status changed or the reported CUMULATIVE
//   paid amount is higher than the stored one.

export interface PaymentRequestRow {
  id: string;
  status: PaymentStatus;
  amount_minor: string | number;
  amount_paid_minor: string | number;
  allow_partial: boolean;
  terminal_id: string | null;
  table_id: string | null;
  row_id: string | null;
  run_id: string | null;
}

export const REQUEST_COLUMNS = ['id', 'status', 'amount_minor', 'amount_paid_minor', 'allow_partial', 'terminal_id', 'table_id', 'row_id', 'run_id'] as const;

export type ApplyResult = PaymentEventOutcome | 'duplicate';

/** Inserts the event; the unique key is the dedupe: null means a duplicate (another delivery stored it first), and the caller changes nothing. */
export async function insertPaymentEvent(tx: Transaction<DB>, ws: string, connectorId: string, eventKey: string, requestId: string | null, outcome: PaymentEventOutcome, payload: Record<string, unknown>): Promise<string | null> {
  const r = await tx
    .insertInto('payment_events')
    .values({ workspace_id: ws, connector_id: connectorId, event_key: eventKey, request_id: requestId, outcome, payload: JSON.stringify(payload) })
    .onConflict((oc) => oc.columns(['workspace_id', 'connector_id', 'event_key']).doNothing())
    .returning('id')
    .executeTakeFirst();
  return r === undefined ? null : String(r.id);
}

export interface ApplyInput {
  ws: string;
  connectorId: string;
  eventKey: string;
  /** the request, as read under its lock */
  cur: PaymentRequestRow;
  status: PaymentStatus;
  /** the CUMULATIVE paid amount in paise the source reports */
  paidMinor: number;
  /** allowlisted fields only (never contact data, a body or a secret) */
  payload: Record<string, unknown>;
  chain: WriteBackChain;
  now: Date;
  /** a webhook records the events that change nothing (`stale`); reconcile does not (it polls: nothing to log when nothing moved) */
  recordStale: boolean;
  /**
   * CE-L5a: the captured payments the PROVIDER reported (a lookup, never a webhook body) and the connector's ledger accounts. When
   * set, each payment is posted to the ledger LAST, in this transaction; a refusal rolls back the event and records `ledger_failed`.
   */
  capture?: { provider: PaymentProvider; cfg: PaymentLedgerConfig; payments: readonly CapturedPayment[] };
}

@Injectable()
export class PaymentStatusApplier {
  readonly #log = new Logger('PaymentApply');

  constructor(
    private readonly writeBack: PaymentWriteBack,
    private readonly ledger: PaymentLedger,
  ) {}

  async apply(tx: Transaction<DB>, p: ApplyInput): Promise<ApplyResult> {
    if (!p.capture) return this.#decide(tx, p);
    // CE-L5a: the ledger post is the LAST lock acquirer of the transaction (ledger-poster.ts), so the event, the request update and
    // the write-back come first, all inside one savepoint. If the ledger refuses (or the provider's payments do not add up to the paid
    // amount) everything of this event is rolled back to the savepoint, the refusal is stored (`ledger_failed`) and announced, and the
    // request stays open for reconcile to retry. Never swallowed: no request is applied with its money unposted.
    await sql`savepoint wb_payment_ledger`.execute(tx);
    // what the rolled-back part registered for after the commit (realtime pushes, notifications of the write-back) must not run
    const mark = afterCommitMark(tx);
    const result = await this.#decide(tx, p);
    // DECISION (CE-L5b LOW 2): a `stale` result posts nothing. A request that was already paid when it was created (razorpay.operations.ts,
    // the create path), or paid before the connector had a ledger config, is therefore NOT posted by a later webhook or reconcile: the
    // apply path only posts what it changes. Those payments are posted by the L5c backfill (a catch-up over already-paid requests);
    // until then they are visible as paid requests with no `pay:` entry.
    if (result === 'duplicate' || result === 'stale') {
      await sql`release savepoint wb_payment_ledger`.execute(tx);
      return result;
    }
    try {
      // DECISION (CE-L5b LOW 3): an `underpaid` result also reaches this post. The captured money IS in the clearing account (the provider
      // took it), so it is posted even though the request stays unchanged (not marked paid); the event says `underpaid`, the ledger says what arrived.
      await this.ledger.postCaptures(tx, { ws: p.ws, connectorId: p.connectorId, provider: p.capture.provider, requestId: p.cur.id, cfg: p.capture.cfg, payments: p.capture.payments, paidMinor: p.paidMinor });
      await sql`release savepoint wb_payment_ledger`.execute(tx);
      return result;
    } catch (err) {
      await sql`rollback to savepoint wb_payment_ledger`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      const code = err instanceof PlatformError ? ((err.details as { reason?: string } | undefined)?.reason ?? err.code) : 'unexpected_error';
      this.#log.error(`ledger post of payment request ${p.cur.id} refused: ${code}`);
      const id = await insertPaymentEvent(tx, p.ws, p.connectorId, `ledger_failed:${p.eventKey}`, p.cur.id, 'ledger_failed', { detail: String(code).slice(0, 80) });
      if (id === null) return 'duplicate';
      await this.writeBack.notify(
        tx,
        { workspaceId: p.ws, tableId: p.cur.table_id, rowId: p.cur.row_id },
        'Payment could not be posted to the ledger',
        'A payment was received but the ledger refused to record it, so the request was not marked paid. It will be retried; check the ledger accounts and bucket of the payment connector.',
      );
      return 'ledger_failed';
    }
  }

  async #decide(tx: Transaction<DB>, p: ApplyInput): Promise<ApplyResult> {
    const { ws, connectorId, cur } = p;
    const store = (outcome: PaymentEventOutcome): Promise<string | null> => insertPaymentEvent(tx, ws, connectorId, p.eventKey, cur.id, outcome, p.payload);
    const noticeTarget = { workspaceId: ws, tableId: cur.table_id, rowId: cur.row_id };

    // the decision is pure (no write): the event is stored with its outcome first, then the request is updated
    const amount = Number(cur.amount_minor);
    const stored = Number(cur.amount_paid_minor);
    const r = applyStatus(cur.status, p.status, p.paidMinor, amount, cur.allow_partial);
    if (r.underpaid) {
      if ((await store('underpaid')) === null) return 'duplicate';
      await this.writeBack.notify(tx, noticeTarget, 'Payment received for less than the amount', 'A payment was reported for less than the requested amount. It was recorded and the request was not marked paid.');
      return 'underpaid';
    }
    // 'applied' iff the status changed or the reported CUMULATIVE paid amount is higher than the stored one
    const higher = p.paidMinor > stored;
    if (!r.changed && !higher) {
      if (!p.recordStale) return 'stale';
      return (await store('stale')) === null ? 'duplicate' : 'stale';
    }
    const eventId = await store('applied');
    if (eventId === null) return 'duplicate';
    const paid = Math.max(stored, p.paidMinor);
    const upd = await tx
      .updateTable('payment_requests')
      .set({ status: r.status, amount_paid_minor: sql`greatest(amount_paid_minor, ${paid})`, updated_at: sql`now()` })
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('id', '=', cur.id)
      .where('status', '=', cur.status)
      .executeTakeFirst();
    if (Number(upd.numUpdatedRows) === 0) {
      // cannot happen while the lock is held. wb_app may not update events, so the way out is to fail the whole transaction (event
      // included): the caller retries and decides again from the stored state.
      throw new Error('payment request changed while locked');
    }
    const wb = await this.writeBack.apply(
      tx,
      { workspaceId: ws, connectorId, requestId: cur.id, tableId: cur.table_id, rowId: cur.row_id },
      { status: r.changed ? r.status : null, amountPaidMinor: paid > stored ? paid : null, paidAt: r.changed && r.status === 'paid' ? p.now : null, paymentUrl: null },
      p.chain,
    );
    if (wb === 'failed') {
      // the status update and the applied event stay committed. wb_app cannot update an event, so a companion event (own key, outcome
      // 'recorded') carries the `writeback_failed` detail. No body, no secret; the row write itself was rolled back to its savepoint.
      await insertPaymentEvent(tx, ws, connectorId, `writeback_failed:${p.eventKey}`, cur.id, 'recorded', { detail: 'writeback_failed', eventId });
    }
    return 'applied';
  }
}
