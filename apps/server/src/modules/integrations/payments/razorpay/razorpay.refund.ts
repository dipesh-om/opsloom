import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { ExecuteResult } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { afterCommitMark, afterCommitRollbackTo } from '../../../../db/after-commit';
import { PlatformError } from '../../../../common/errors';
import type { DB } from '../../../../db/schema.generated';
import { assertPermission } from '../../../tables/permission';
import { writeAuditEntry } from '../../../workspace/audit.service';
import type { FinishRetry } from '../../../jobs/finish-retry';
import type { GuardedTransport, NativeOperation, NativeResult } from '../../native-operation.port';
import { NativeOperationRegistry } from '../native-operations';
import { PaymentLedger, PAYMENT_ID_RE, type PostedPayment } from '../payment-ledger';
import { bad, is2xx, isObj, loadPaymentRequest, only, ok, parseJson, providerFailure, redactProviderText, refuse, synth, text, transportFailure, uuidInput } from '../operation-kit';

// CE-L5b: refund a captured Razorpay payment (`refund_payment`), and reverse it in the ledger.
//
//   - Who: a person holding BOTH `manage_integrations` (the executor checks it for every write; checked again here) and `ledger_post`.
//     A workflow, a post-action or any non-user actor is refused: a refund is never an effect of a run (API / operation only).
//   - What can be refunded: a payment this platform posted to the ledger (so its amount was verified with the provider at capture),
//     at most its posted amount in total over all refunds, partial refunds included. A second look at the provider (GET payment) checks
//     that it is still captured, in INR, for the posted amount and has that much left to refund, before the money moves.
//   - Concurrency: `prepare` locks the payment request row, sums the refunds that hold money (creating, pending, processed, unknown) and
//     inserts the new one in the same transaction, so two simultaneous refunds cannot both pass the cap.
//   - Idempotency: the caller's `idempotencyKey` (one per connector) names one refund; the same key with the same payment and amount
//     resumes it, with another payment or amount it is a conflict. The refund row id goes to Razorpay as `X-Refund-Idempotency`, so a
//     retry after a lost answer cannot refund twice.
//   - Ledger: the provider's refund id keys the entry (`refund:{connector}:{refund id}`); the entry moves the amount back from the revenue
//     to the clearing account of the payment's own entry. The provider has already moved the money when the ledger is asked, so a ledger
//     refusal is contained in a savepoint and recorded (`ledger_state = 'failed'`), never lost: the refund row says what is still to post.
//   - Money in doubt (a timeout, a 5xx): the row stays `unknown` and keeps holding its amount; L5c reconciles it against the provider.

const PROVIDER = 'razorpay';
const KEY = 'refund_payment';
const LIST_KEY = 'fetch_payment_refunds';
const LIST_PAGE = 100;
const KEY_RE = /^[A-Za-z0-9_.:-]{8,64}$/;
/** A `creating` row younger than this belongs to a call still sending; the same key must wait for it. */
const IN_FLIGHT_MS = 2 * 60_000;
const HOLDING = ['creating', 'pending', 'processed', 'unknown'] as const;
const SAVEPOINT = 'wb_refund_ledger';

interface RefundState {
  refundId: string;
  requestId: string;
  paymentId: string;
  amountMinor: number;
  postedMinor: number;
  reason: string | null;
  /** the row was `creating`/`unknown` before this call: an earlier POST may have been applied, so nothing here may release its amount */
  resumed: boolean;
}

interface RefundRow {
  id: string;
  request_id: string;
  provider_payment_id: string;
  provider_refund_id: string | null;
  amount_minor: number;
  status: string;
  ledger_state: string;
  reason: string | null;
}

const outputOf = (r: { id: string; provider_refund_id: string | null; provider_payment_id: string; amount_minor: number; status: string; ledger_state: string }, replayed = false) => ({
  refundId: r.id,
  providerRefundId: r.provider_refund_id,
  paymentId: r.provider_payment_id,
  amountMinor: r.amount_minor,
  status: r.status,
  ledgerState: r.ledger_state,
  replayed,
});

const asRow = (r: { id: string; request_id: string; provider_payment_id: string; provider_refund_id: string | null; amount_minor: unknown; status: string; ledger_state: string; reason: string | null }): RefundRow => ({ ...r, amount_minor: Number(r.amount_minor) });

@Injectable()
export class RazorpayRefunds implements OnModuleInit {
  constructor(
    private readonly registry: NativeOperationRegistry,
    private readonly ledger: PaymentLedger,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.operation());
    this.registry.register(this.listOperation());
  }

  /** The amount of refunds of one payment that hold money, optionally without one row (the one being resumed). */
  async #held(tx: Transaction<DB>, ws: string, connectorId: string, paymentId: string, exceptId: string | null): Promise<number> {
    let q = tx
      .selectFrom('payment_refunds')
      .select(sql<string>`coalesce(sum(amount_minor), 0)::text`.as('total'))
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('provider_payment_id', '=', paymentId)
      .where('status', 'in', [...HOLDING]);
    if (exceptId !== null) q = q.where('id', '!=', exceptId);
    return Number((await q.executeTakeFirstOrThrow()).total);
  }

  /**
   * Moves a row, only from the statuses given (default: the two unsettled ones), so a slower twin of the same call can never write
   * over a row another call already settled. A move that is not a success never touches a row that has its provider refund id.
   * Returns how many rows moved (0: someone else got there first).
   */
  async #settle(tx: Transaction<DB>, ws: string, id: string, set: { status?: string; provider_refund_id?: string; ledger_state?: string }, from: readonly string[] = ['creating', 'unknown']): Promise<number> {
    let q = tx.updateTable('payment_refunds').set({ ...set, updated_at: sql`now()` }).where('workspace_id', '=', ws).where('id', '=', id).where('status', 'in', [...from]);
    if (set.provider_refund_id === undefined && set.status !== undefined) q = q.where('provider_refund_id', 'is', null);
    return Number((await q.executeTakeFirst()).numUpdatedRows);
  }

  async #post(http: GuardedTransport, state: RefundState, path: string): Promise<NativeResult> {
    const body: Record<string, unknown> = { amount: state.amountMinor, receipt: state.refundId, notes: { wb_refund: state.refundId, ...(state.reason ? { reason: state.reason } : {}) } };
    const res = await http.send({ method: 'POST', path: `${path}/refund`, headers: { 'X-Refund-Idempotency': state.refundId }, body });
    return { kind: 'response', result: res, data: { stage: 'refund' } };
  }

  /**
   * CE-L5c: the provider's refunds of one payment (read only, for the reconcile job). Our refund row id travels to Razorpay as the
   * `receipt` and the `wb_refund` note, so a refund whose answer was lost is found again by it.
   */
  listOperation(): NativeOperation {
    const key = LIST_KEY;
    return {
      provider: PROVIDER,
      key,
      readOnly: true,
      ledgerInputs: (raw) => ({ paymentId: typeof raw.paymentId === 'string' ? raw.paymentId.slice(0, 64) : null }),
      prepare: async (tx, ctx, raw) => {
        only(key, raw, ['paymentId']);
        const paymentId = text(key, raw.paymentId, '/paymentId', 64) as string;
        if (!PAYMENT_ID_RE.test(paymentId)) throw bad(key, '/paymentId', 'is not a payment id');
        // only a payment this connector has a refund of: the operation is not a way to browse the provider account
        const known = await tx.selectFrom('payment_refunds').select('id').where('workspace_id', '=', ctx.tenant.workspaceId).where('connector_id', '=', ctx.connector.id).where('provider_payment_id', '=', paymentId).limit(1).executeTakeFirst();
        if (!known) throw new PlatformError('not_found', 'Not found');
        return { state: { paymentId } };
      },
      perform: async (st, http) => {
        const { paymentId } = st as { paymentId: string };
        return { kind: 'response', result: await http.send({ method: 'GET', path: `/payments/${encodeURIComponent(paymentId)}/refunds`, query: { count: String(LIST_PAGE) } }) };
      },
      finish: async (_tx, ctx, _st, result): Promise<ExecuteResult | FinishRetry> => {
        if (result.kind === 'error') return transportFailure(ctx, result);
        if (!is2xx(result.result)) return providerFailure('Razorpay', (r) => descriptionOf(r), ctx, result.result, true);
        const body = parseJson(result.result.text);
        if (!isObj(body) || !Array.isArray(body.items)) return refuse('Razorpay answered the refund list in a shape this platform does not know', 'unknown', result.result.status);
        const refunds: { id: string; paymentId: string; amountMinor: number; status: string; wbRefund: string | null }[] = [];
        for (const x of body.items as unknown[]) {
          // an item this platform cannot read could be OUR refund: the whole list proves nothing (never "absent")
          if (!isObj(x) || typeof x.id !== 'string' || !PAYMENT_ID_RE.test(x.id) || typeof x.payment_id !== 'string' || typeof x.amount !== 'number' || !Number.isSafeInteger(x.amount) || (x.status !== 'pending' && x.status !== 'processed' && x.status !== 'failed')) {
            return refuse('Razorpay answered the refund list with a refund this platform cannot read; the outcome is unknown', 'unknown', result.result.status);
          }
          const note = isObj(x.notes) && typeof x.notes.wb_refund === 'string' ? x.notes.wb_refund : null;
          const receipt = typeof x.receipt === 'string' ? x.receipt : null;
          refunds.push({ id: x.id, paymentId: x.payment_id, amountMinor: x.amount, status: x.status, wbRefund: note ?? receipt });
        }
        // a full page may not hold every refund of the payment (no paging): the caller must not read "not listed" from it
        return ok({ refunds, full: (body.items as unknown[]).length >= LIST_PAGE });
      },
    };
  }

  operation(): NativeOperation {
    return {
      provider: PROVIDER,
      key: KEY,
      readOnly: false,
      ledgerInputs: (raw) => ({
        requestId: typeof raw.requestId === 'string' ? raw.requestId.slice(0, 40) : null,
        paymentId: typeof raw.paymentId === 'string' ? raw.paymentId.slice(0, 64) : null,
        amountMinor: typeof raw.amountMinor === 'number' ? raw.amountMinor : null,
        idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey.slice(0, 64) : null,
      }),
      prepare: async (tx, ctx, raw) => {
        only(KEY, raw, ['requestId', 'paymentId', 'amountMinor', 'idempotencyKey', 'reason']);
        const ws = ctx.tenant.workspaceId;
        const actor = ctx.tenant.actor;
        // a refund moves money out: a person, with both permissions, decided it. Nothing else may (not a workflow, not a post-action).
        if (actor.kind !== 'user' || actor.userId === null) throw new PlatformError('missing_permission', 'A refund can only be requested by a person', { permission: 'ledger_post' });
        await assertPermission(tx, ws, 'manage_integrations');
        await assertPermission(tx, ws, 'ledger_post');
        const requestId = uuidInput(KEY, raw.requestId, '/requestId');
        const paymentId = text(KEY, raw.paymentId, '/paymentId', 64) as string;
        if (!PAYMENT_ID_RE.test(paymentId)) throw bad(KEY, '/paymentId', 'is not a payment id');
        const amountMinor = raw.amountMinor;
        if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor < 1) throw bad(KEY, '/amountMinor', 'must be a positive integer number of paise');
        const idempotencyKey = text(KEY, raw.idempotencyKey, '/idempotencyKey', 64) as string;
        if (!KEY_RE.test(idempotencyKey)) throw bad(KEY, '/idempotencyKey', 'must be 8 to 64 letters, digits or _ . : -');
        const reason = text(KEY, raw.reason, '/reason', 200, false) ?? null;

        // the request row is the lock every refund of its payments goes through
        const request = await loadPaymentRequest(tx, ws, ctx.connector.id, { id: requestId }, true);
        if (!request) throw new PlatformError('not_found', 'Not found');
        const posted = await this.ledger.postedPayment(tx, ws, ctx.connector.id, paymentId);
        if (!posted || posted.requestId !== request.id) {
          throw new PlatformError('conflict', 'Only a payment of this request that was posted to the ledger can be refunded', { reason: 'payment_not_posted' });
        }

        const prior = await tx
          .selectFrom('payment_refunds')
          .select(['id', 'request_id', 'provider_payment_id', 'provider_refund_id', 'amount_minor', 'status', 'ledger_state', 'reason', 'updated_at'])
          .where('workspace_id', '=', ws)
          .where('connector_id', '=', ctx.connector.id)
          .where('idempotency_key', '=', idempotencyKey)
          .executeTakeFirst();
        let row: RefundRow;
        let resumed = false;
        if (prior) {
          row = asRow(prior);
          if (row.request_id !== request.id || row.provider_payment_id !== paymentId || row.amount_minor !== amountMinor) {
            throw new PlatformError('conflict', 'This idempotency key was used for a different refund', { reason: 'idempotency_mismatch' });
          }
          // a refund the provider accepted (or refused for good) is answered from the record, with no second call
          if (row.status === 'pending' || row.status === 'processed') return { state: null, skip: ok(outputOf(row, true)) };
          // creating / unknown / failed: resume it. Razorpay deduplicates on the refund row id, so a repeat cannot refund twice. A failed
          // row holds nothing, so it is checked against the cap again like a new one.
          // a call of the same key is still in flight (its row was written moments ago): wait for it rather than race it
          if (row.status === 'creating' && Date.now() - new Date(prior.updated_at as unknown as string | Date).getTime() < IN_FLIGHT_MS) {
            throw new PlatformError('conflict', 'A refund with this idempotency key is still being sent', { reason: 'refund_in_progress' });
          }
          resumed = row.status !== 'failed';
          if (row.status === 'failed') await this.#settle(tx, ws, row.id, { status: 'creating' }, ['failed']);
          // the resumed call is a new send: the row's idle time starts again, so a reconcile that listed the provider's refunds before
          // this POST landed cannot read "not there" off an old updated_at and release the amount (the settler re-checks under the lock)
          else await tx.updateTable('payment_refunds').set({ updated_at: sql`now()` }).where('workspace_id', '=', ws).where('id', '=', row.id).where('status', 'in', ['creating', 'unknown']).execute();
        } else {
          row = { id: '', request_id: request.id, provider_payment_id: paymentId, provider_refund_id: null, amount_minor: amountMinor, status: 'creating', ledger_state: 'none', reason };
        }
        const held = await this.#held(tx, ws, ctx.connector.id, paymentId, row.id || null);
        if (held + amountMinor > posted.amountMinor) {
          throw new PlatformError('conflict', 'The refund is more than what is left of the payment', { reason: 'refund_exceeds_payment', paymentMinor: posted.amountMinor, refundedMinor: held, requestedMinor: amountMinor });
        }
        if (!prior) {
          const inserted = await tx
            .insertInto('payment_refunds')
            .values({ workspace_id: ws, connector_id: ctx.connector.id, request_id: request.id, provider_payment_id: paymentId, amount_minor: amountMinor, idempotency_key: idempotencyKey, actor_id: actor.userId, reason })
            .returning('id')
            .executeTakeFirstOrThrow()
            .catch((e: unknown) => {
              // the same key first used at the same moment for ANOTHER request (that request's lock does not serialise this one)
              if ((e as { code?: string })?.code === '23505') throw new PlatformError('conflict', 'This idempotency key was used for a different refund', { reason: 'idempotency_mismatch' });
              throw e;
            });
          row.id = inserted.id;
        }
        const state: RefundState = { refundId: row.id, requestId: request.id, paymentId, amountMinor, postedMinor: posted.amountMinor, reason: row.reason, resumed };
        return { state };
      },
      perform: async (st, http) => {
        const state = st as RefundState;
        const path = `/payments/${encodeURIComponent(state.paymentId)}`;
        // the provider is asked before any money moves: the payment must be captured, in INR, for the amount the ledger holds, with enough left
        // A RESUMED row (an earlier POST may have been applied: the answer was lost) skips this look: the payment then shows the money of
        // that very refund as already refunded. It goes straight to the POST, which Razorpay deduplicates on the refund row id.
        if (state.resumed) return await this.#post(http, state, path);
        let look;
        try {
          look = await http.send({ method: 'GET', path });
        } catch (e) {
          // nothing but a read was attempted: no money can have moved
          return { kind: 'error', error: e instanceof Error ? e.message : 'The lookup failed', sent: false, data: { stage: 'verify' } };
        }
        if (!is2xx(look)) return { kind: 'response', result: look, data: { stage: 'verify' } };
        const pay = parseJson(look.text);
        const refunded = isObj(pay) && typeof pay.amount_refunded === 'number' ? pay.amount_refunded : 0;
        const why = !isObj(pay)
          ? 'Razorpay answered in a shape this platform does not know'
          : pay.status !== 'captured' && pay.status !== 'refunded'
            ? `The payment is ${typeof pay.status === 'string' ? pay.status.slice(0, 30) : 'not captured'} at Razorpay`
            : pay.currency !== 'INR' || pay.amount !== state.postedMinor
              ? 'Razorpay reports the payment with another amount or currency than the ledger holds'
              : !Number.isSafeInteger(refunded) || refunded < 0 || (pay.amount as number) - refunded < state.amountMinor
                ? 'Razorpay reports less left to refund than requested'
                : null;
        if (why !== null) return { kind: 'response', result: synth(409, { error: { description: why } }), data: { stage: 'verify' } };
        return await this.#post(http, state, path);
      },
      finish: async (tx, ctx, st, result): Promise<ExecuteResult | FinishRetry> => {
        const state = st as RefundState;
        const ws = ctx.tenant.workspaceId;
        // an answer that cannot be told apart from "refunded": hold the amount (unknown) until a person or L5c reconciles it
        if (result.kind === 'error') {
          if (result.sent === false || result.blocked) await this.#settle(tx, ws, state.refundId, { status: 'failed' });
          else await this.#settle(tx, ws, state.refundId, { status: 'unknown' });
          return transportFailure(ctx, result);
        }
        const stage = (result.data as { stage?: string } | undefined)?.stage;
        const res = result.result;
        if (!is2xx(res) || stage === 'verify') {
          const failed = providerFailure('Razorpay', (r) => descriptionOf(r), ctx, res, true);
          const cls = 'responseClass' in failed ? failed.responseClass : 'permanent';
          // nothing was sent (verify stage), or the provider refused it for good: no money moved, the amount is released
          const status = stage === 'verify' || cls === 'permanent' ? 'failed' : cls === 'unknown' ? 'unknown' : 'creating';
          await this.#settle(tx, ws, state.refundId, { status });
          return failed;
        }
        const refund = parseJson(res.text);
        const id = isObj(refund) && typeof refund.id === 'string' && PAYMENT_ID_RE.test(refund.id) ? refund.id : null;
        const status = isObj(refund) && (refund.status === 'pending' || refund.status === 'processed' || refund.status === 'failed') ? refund.status : null;
        if (!isObj(refund) || id === null || status === null || refund.payment_id !== state.paymentId || refund.amount !== state.amountMinor) {
          // the provider took the call but the answer is not the refund that was asked for: money may have moved
          await this.#settle(tx, ws, state.refundId, { status: 'unknown' });
          return refuse('Razorpay answered the refund with something this platform cannot match to the request; the outcome is unknown', 'unknown', res.status);
        }
        if (status === 'failed') {
          await this.#settle(tx, ws, state.refundId, { status: 'failed', provider_refund_id: id });
          return refuse('Razorpay reported the refund as failed', 'permanent', res.status);
        }
        // the money has left: record the refund first (only from an unsettled status), then ask the ledger LAST (it is the last lock acquirer of the transaction)
        const moved = await this.#settle(tx, ws, state.refundId, { status, provider_refund_id: id, ledger_state: 'posted' });
        if (moved === 0) {
          // another call of the same key settled this row first: answer with what it recorded, audit and post nothing twice
          const now = await tx.selectFrom('payment_refunds').select(['id', 'provider_refund_id', 'provider_payment_id', 'amount_minor', 'status', 'ledger_state']).where('workspace_id', '=', ws).where('id', '=', state.refundId).executeTakeFirstOrThrow();
          if (now.provider_refund_id !== id || (now.status !== 'pending' && now.status !== 'processed')) {
            return refuse('The refund was recorded by another call with a different outcome', 'unknown', res.status);
          }
          return ok(outputOf({ ...now, amount_minor: Number(now.amount_minor) }, true));
        }
        const posted = await this.ledger.postedPayment(tx, ws, ctx.connector.id, state.paymentId);
        await writeAuditEntry(tx, ctx.tenant, {
          action: 'payment.refund',
          targetType: 'payment_request',
          targetId: state.requestId,
          data: { connectorId: ctx.connector.id, paymentId: state.paymentId, providerRefundId: id, refundId: state.refundId, amountMinor: state.amountMinor, status },
        });
        let ledgerState = 'posted';
        await sql`savepoint ${sql.raw(SAVEPOINT)}`.execute(tx);
        const mark = afterCommitMark(tx);
        try {
          if (!posted) throw new PlatformError('invalid_config', 'The payment is no longer in the ledger');
          await this.ledger.postRefund(tx, ctx.tenant, { connectorId: ctx.connector.id, provider: PROVIDER, requestId: state.requestId, paymentId: state.paymentId, refundId: id, amountMinor: state.amountMinor, posted: posted as PostedPayment });
          await sql`release savepoint ${sql.raw(SAVEPOINT)}`.execute(tx);
        } catch (err) {
          if (!(err instanceof PlatformError)) throw err; // a transient database error is retried by the executor, not recorded as a refusal
          await sql`rollback to savepoint ${sql.raw(SAVEPOINT)}`.execute(tx);
          afterCommitRollbackTo(tx, mark);
          ledgerState = 'failed';
          await this.#settle(tx, ws, state.refundId, { ledger_state: 'failed' }, ['pending', 'processed']);
        }
        return ok(outputOf({ id: state.refundId, provider_refund_id: id, provider_payment_id: state.paymentId, amount_minor: state.amountMinor, status, ledger_state: ledgerState }));
      },
    };
  }
}

function descriptionOf(res: { text: string }): string | null {
  const body = parseJson(res.text);
  const e = isObj(body) && isObj(body.error) ? body.error : null;
  return e !== null && typeof e.description === 'string' ? redactProviderText(e.description, {}) : null;
}
