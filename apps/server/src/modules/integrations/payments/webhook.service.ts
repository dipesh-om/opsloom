import { Inject, Injectable, Logger } from '@nestjs/common';
import { type PaymentEventOutcome, type PaymentProvider, type PaymentStatus } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { ENV, type Env } from '../../../config/env';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import type { Actor, TenantContext } from '../../../common/request-context';
import { IntegrationsService } from '../integrations.service';
import { PaymentInstallService } from './install.service';
import { afterCommitMark, afterCommitRollbackTo } from '../../../db/after-commit';
import { refundsOfLookup, type CashfreeRefund } from './cashfree/cashfree.shapes';
import { ledgerConfigOf, PaymentLedger, type CapturedPayment, type PaymentLedgerConfig } from './payment-ledger';
import { parseLookup } from './reconcile.logic';
import { matchRefund, parseRefundList } from './refund-reconcile.logic';
import { RefundSettler, type ProviderRefund } from './refund-settle';
import { getPaymentProvider, type MappedPaymentEvent, type WebhookRequest } from './providers';
import { insertPaymentEvent, PaymentStatusApplier, REQUEST_COLUMNS, type PaymentRequestRow } from './payment-apply';
import { PaymentsWebhookLimiter } from './webhook.limiter';
import { sha256Hex } from './webhook-kit';
import { PaymentWriteBack } from './writeback';

const MAX_WEBHOOK_BYTES = 1024 * 1024;

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');
const limited = (waitSeconds: number): PlatformError => new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: waitSeconds });
// One message for every failed check (missing, malformed, wrong, stale): nothing says which one failed.
const badSignature = (): PlatformError => new PlatformError('invalid_signature', 'The signature is not valid.');

const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
type Verification = { kind: 'none' } | { kind: 'pending' } | { kind: 'verified'; cfg: PaymentLedgerConfig; status: PaymentStatus; paidMinor: number; payments: CapturedPayment[] };

/** CE-L5c: what the provider said about the refund an event names (its list, never the body). */
type RefundVerification = { kind: 'none' } | { kind: 'pending'; requestId: string } | { kind: 'cashfree'; requestId: string; refund: CashfreeRefund } | { kind: 'cashfree_refused'; requestId: string; reason: string } | { kind: 'absent'; requestId: string; full: boolean } | { kind: 'report'; requestId: string; rowId: string; report: ProviderRefund };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WebhookResult = PaymentEventOutcome | 'duplicate';

export interface ReceiveInput {
  connectorId: string;
  rawBody: Buffer;
  headers: WebhookRequest['headers'];
  ip: string;
  requestId: string;
}


/**
 * Track H Task 7: the public payment webhook receiver (02 §13.4, order fixed):
 *   per-IP bucket (controller) -> connector lookup (`private.payment_webhook_target`, the connector id in the URL alone decides
 *   the workspace) -> size cap -> signature on the RAW bytes -> parse -> ONE `withWorker(workspace)` transaction (lock the request,
 *   dedupe, terminal check, status machine, update, insert the event, savepointed write-back).
 * A failed check answers 401 with one fixed message and stores nothing. Nothing of the body, a header or a secret is logged.
 */
@Injectable()
export class PaymentWebhookService {
  readonly #log = new Logger('PaymentWebhook');

  constructor(
    private readonly db: DbService,
    private readonly install: PaymentInstallService,
    private readonly limiter: PaymentsWebhookLimiter,
    private readonly writeBack: PaymentWriteBack,
    private readonly applier: PaymentStatusApplier,
    private readonly refunds: RefundSettler,
    private readonly integrations: IntegrationsService,
    @Inject(ENV) private readonly env: Env,
    private readonly ledger: PaymentLedger,
  ) {}

  /** Replaced in tests. */
  now: () => Date = () => new Date();

  async receive(input: ReceiveInput): Promise<WebhookResult> {
    const { connectorId, rawBody, requestId } = input;
    const target = await this.db.withQueue(requestId, async (tx) => {
      const r = await sql<{ workspace_id: string; provider: string; environment: string }>`select workspace_id, provider, environment from private.payment_webhook_target(${connectorId}::uuid)`.execute(tx);
      return r.rows[0];
    });
    if (!target) throw notFound();
    if (rawBody.length > MAX_WEBHOOK_BYTES) throw new PlatformError('payload_too_large', 'The body is too large');
    const ws = target.workspace_id;
    const provider = getPaymentProvider(target.provider as PaymentProvider);
    const req: WebhookRequest = { rawBody, headers: input.headers };

    const fail = (): never => {
      const wait = this.limiter.failed(input.ip, connectorId);
      throw wait !== null ? limited(wait) : badSignature();
    };
    // a header of the wrong shape cannot be a signature: no secret is read for it
    if (!provider.wellFormed(req)) return fail();
    const secrets = await this.db.withWorker(ws, requestId, (tx) => (target.provider === 'razorpay' ? this.install.webhookSecrets(tx, ws, connectorId) : this.install.clientSecrets(tx, ws, connectorId)));
    if (!provider.verifyWebhook(req, secrets, this.now(), { maxAgeSeconds: this.env.PAYMENTS_WEBHOOK_MAX_AGE_SECONDS })) return fail();

    // (Track X, Q6) a verified call, so the workspace's state may be acted on. Suspended: a retryable 503 and nothing stored (a stored
    // event would dedupe the provider's retry and the payment would never be applied after the resume). Deleting: accepted (200) with no
    // effect, so the provider stops retrying; the workspace is going away.
    const wsStatus = await this.db.withWorker(ws, requestId, async (tx) => (await sql<{ status: string }>`select status from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.status);
    if (wsStatus === 'suspended') throw new PlatformError('queue_backpressure', 'This workspace is not accepting calls right now; retry later', { retryAfterSeconds: 60 });
    if (wsStatus !== 'active') return 'recorded';

    // verified: only now is the body parsed. A valid signature over invalid JSON is stored as recorded (200), not a 500: no retry storm.
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      body = undefined;
    }
    if (typeof body !== 'object' || body === null) {
      return this.#record(ws, connectorId, requestId, `raw:${sha256Hex(rawBody)}`, { reason: 'unparseable' });
    }
    const mapped = provider.mapEvent(body);
    const eventKey = provider.eventKey(req, body);
    const chain = await this.#chain(ws, connectorId, requestId, mapped);
    const verified = await this.#verify(ws, connectorId, requestId, target.provider as PaymentProvider, mapped);
    const refund = await this.#verifyRefund(ws, connectorId, requestId, target.provider as PaymentProvider, mapped);
    // A refund event whose lookup told nothing (it did not answer, or a full page may hide our refund) is NOT stored: a stored event would
    // dedupe the provider's redelivery, and reconcile does not select every row such an event can name (a released `failed` row with no
    // provider id, revived by this very event). A retryable 503 makes the provider deliver it again once the lookup can answer.
    if (refund.kind === 'pending' || (refund.kind === 'absent' && refund.full)) {
      throw new PlatformError('queue_backpressure', 'The refund could not be confirmed with the provider right now; retry later', { retryAfterSeconds: 60 });
    }
    return this.db.withWorker(ws, requestId, (tx) => this.#process(tx, { ws, connectorId, provider: target.provider as PaymentProvider, eventKey, mapped, chain, verified, refund }));
  }

  /**
   * CE-L5a: a payment event of a connector that posts to the ledger is never trusted for money. The provider is asked (a read-only
   * lookup of the payment link, or of the Cashfree order) and ITS answer, not the body, supplies the status, the amount and the payment ids. When the lookup
   * does not answer, the event is stored as `pending` and applied by reconcile; nothing is posted from unverified data.
   */
  async #verify(ws: string, connectorId: string, requestId: string, provider: PaymentProvider, mapped: MappedPaymentEvent): Promise<Verification> {
    if ((provider !== 'razorpay' && provider !== 'cashfree') || (mapped.status !== 'paid' && mapped.status !== 'partially_paid')) return { kind: 'none' };
    const found = await this.db.withWorker(ws, requestId, async (tx) => {
      const pc = await tx
        .selectFrom('payment_connectors as p')
        .innerJoin('connectors as c', (j) => j.onRef('c.workspace_id', '=', 'p.workspace_id').onRef('c.id', '=', 'p.connector_id'))
        .select(['p.config as config', 'c.key as key'])
        .where('p.workspace_id', '=', ws)
        .where('p.connector_id', '=', connectorId)
        .executeTakeFirst();
      const cfg = ledgerConfigOf(pc?.config);
      if (!pc || cfg === null) return null;
      const req = (await this.#find(tx, ws, connectorId, mapped, ['id'] as const, false)) as { id: string } | undefined;
      return req ? { cfg, key: pc.key, requestId: req.id } : null;
    });
    if (!found) return { kind: 'none' };
    try {
      const ctx: TenantContext = { workspaceId: ws, requestId, actor: SYSTEM_ACTOR };
      const result = await this.integrations.execute(ctx, { operation: `${found.key}.${provider === 'cashfree' ? 'fetch_order' : 'fetch_payment_link'}`, inputs: { requestId: found.requestId }, context: 'pre_call', requireReadOnly: true });
      const l = parseLookup(result);
      if (l.kind === 'found') return { kind: 'verified', cfg: found.cfg, status: l.status, paidMinor: l.paidMinor, payments: l.payments };
    } catch {
      // any failure to ask is "pending": the body proves nothing about money
    }
    return { kind: 'pending' };
  }

  /**
   * CE-L5c: a refund event NAMES a refund and nothing more: our refund row is found by the id we sent (receipt / note) or by the
   * provider refund id the row has, and the provider is asked for its refunds of that row's payment (the read-only lookup the reconcile
   * job uses). Its list, not the body, decides the status and the amount. A lookup that does not answer is `pending`: nothing is stored and the delivery is refused with a retryable 503.
   */
  async #verifyRefund(ws: string, connectorId: string, requestId: string, provider: PaymentProvider, mapped: MappedPaymentEvent): Promise<RefundVerification> {
    const named = mapped.refund;
    if (provider === 'cashfree' && named) return this.#verifyCashfreeRefund(ws, connectorId, requestId, mapped, named.providerRefundId);
    if (provider !== 'razorpay' || !named) return { kind: 'none' };
    const found = await this.db.withWorker(ws, requestId, async (tx) => {
      const base = () =>
        tx
          .selectFrom('payment_refunds as f')
          .innerJoin('connectors as c', (j) => j.onRef('c.workspace_id', '=', 'f.workspace_id').onRef('c.id', '=', 'f.connector_id'))
          .select(['f.id as id', 'f.request_id as requestId', 'f.provider_payment_id as paymentId', 'f.provider_refund_id as providerRefundId', 'c.key as key'])
          .where('f.workspace_id', '=', ws)
          .where('f.connector_id', '=', connectorId);
      if (named.wbRefund !== null && UUID_RE.test(named.wbRefund)) {
        const byId = await base().where('f.id', '=', named.wbRefund).executeTakeFirst();
        if (byId) return byId;
      }
      return named.providerRefundId !== null ? base().where('f.provider_refund_id', '=', named.providerRefundId).executeTakeFirst() : undefined;
    });
    if (!found) return { kind: 'none' };
    try {
      const ctx: TenantContext = { workspaceId: ws, requestId, actor: SYSTEM_ACTOR };
      const result = await this.integrations.execute(ctx, { operation: `${found.key}.fetch_payment_refunds`, inputs: { paymentId: found.paymentId }, context: 'pre_call', requireReadOnly: true });
      const l = parseRefundList(result);
      if (l.kind === 'found') {
        const report = matchRefund({ id: found.id, providerRefundId: found.providerRefundId }, l.refunds);
        return report ? { kind: 'report', requestId: found.requestId, rowId: found.id, report } : { kind: 'absent', requestId: found.requestId, full: l.full };
      }
    } catch {
      // any failure to ask is "pending": the body proves nothing about money
    }
    return { kind: 'pending', requestId: found.requestId };
  }

  /**
   * PAY-GAP-7: a Cashfree refund event NAMES a refund; only a connector that posts to the ledger has anything to reverse. The provider is
   * asked for the order's refunds (read-only `fetch_order` with `refunds: true`) and ITS entry for that refund id decides the status, the
   * amount and the payment. A lookup that does not answer is `pending` (the delivery is refused with a retryable 503); a refund the list
   * does not hold is `absent` (recorded).
   */
  async #verifyCashfreeRefund(ws: string, connectorId: string, requestId: string, mapped: MappedPaymentEvent, refundId: string | null): Promise<RefundVerification> {
    const found = await this.db.withWorker(ws, requestId, async (tx) => {
      const pc = await tx
        .selectFrom('payment_connectors as p')
        .innerJoin('connectors as c', (j) => j.onRef('c.workspace_id', '=', 'p.workspace_id').onRef('c.id', '=', 'p.connector_id'))
        .select(['p.config as config', 'c.key as key'])
        .where('p.workspace_id', '=', ws)
        .where('p.connector_id', '=', connectorId)
        .executeTakeFirst();
      if (!pc || ledgerConfigOf(pc.config) === null) return null;
      const req = (await this.#find(tx, ws, connectorId, mapped, ['id'] as const, false)) as { id: string } | undefined;
      return req ? { key: pc.key, requestId: req.id } : null;
    });
    if (!found) return { kind: 'none' };
    try {
      const ctx: TenantContext = { workspaceId: ws, requestId, actor: SYSTEM_ACTOR };
      const result = await this.integrations.execute(ctx, { operation: `${found.key}.fetch_order`, inputs: { requestId: found.requestId, refunds: true }, context: 'pre_call', requireReadOnly: true });
      // a PERMANENT refusal (shape drift, unsupported currency, a hard 4xx) will not heal by redelivery: it is recorded as a ledger failure with a notice
      if (!result.ok && result.responseClass === 'permanent') return { kind: 'cashfree_refused', requestId: found.requestId, reason: String(result.error ?? 'lookup refused').slice(0, 80) };
      if (result.ok && (result.output as { found?: unknown } | null)?.found === false) return { kind: 'cashfree_refused', requestId: found.requestId, reason: 'the provider does not know the order' };
      const list = refundsOfLookup(result);
      if (list !== null) {
        const hit = refundId === null ? undefined : list.find((r) => r.id === refundId);
        // the body says SUCCESS but the provider's list is behind (the refund is absent or still PENDING): storing the event would dedupe every
        // redelivery (the key carries the body status) and the refund would never reach the ledger, so refuse the delivery (503) and ask again
        const bodySuccess = String((mapped.payload as Record<string, unknown>).refundStatus ?? '').toUpperCase() === 'SUCCESS';
        if (bodySuccess && (!hit || hit.status === 'pending')) return { kind: 'pending', requestId: found.requestId };
        return hit ? { kind: 'cashfree', requestId: found.requestId, refund: hit } : { kind: 'absent', requestId: found.requestId, full: false };
      }
    } catch {
      // any failure to ask is "pending": the body proves nothing about money
    }
    return { kind: 'pending', requestId: found.requestId };
  }

  /** The invoke chain of the request's run, read BEFORE the main transaction (it opens its own connection). */
  async #chain(ws: string, connectorId: string, requestId: string, mapped: MappedPaymentEvent): Promise<{ depth: number; rootRunId: string | null }> {
    const none = { depth: 0, rootRunId: null };
    if (mapped.status === null) return none;
    const found = await this.db.withWorker(ws, requestId, async (tx) => (await this.#find(tx, ws, connectorId, mapped, ['id', 'run_id', 'row_id'] as const, false)) as { run_id: string | null; row_id: string | null } | undefined);
    if (!found || found.row_id === null || found.run_id === null) return none;
    return this.writeBack.chainOf(ws, found.run_id, requestId);
  }

  /**
   * The request an event is about, scoped to workspace + connector: by `provider_reference` first (the `wb_` id we sent as
   * reference_id), then by the provider's own id (Razorpay payment link id) when the reference is absent or finds nothing.
   */
  async #find<C extends readonly (keyof PaymentRequestRow)[]>(tx: Transaction<DB>, ws: string, connectorId: string, mapped: MappedPaymentEvent, cols: C, lock: boolean): Promise<unknown> {
    const base = (): any => {
      const q = tx.selectFrom('payment_requests').select(cols as unknown as never).where('workspace_id', '=', ws).where('connector_id', '=', connectorId);
      return q;
    };
    const lockIf = (q: any): any => (lock ? q.forUpdate() : q);
    if (mapped.providerReference !== null) {
      const r = await lockIf(base().where('provider_reference', '=', mapped.providerReference)).executeTakeFirst();
      if (r) return r;
    }
    if (mapped.providerId !== undefined && mapped.providerId !== null) return lockIf(base().where('provider_id', '=', mapped.providerId)).executeTakeFirst();
    return undefined;
  }

  async #record(ws: string, connectorId: string, requestId: string, eventKey: string, payload: Record<string, unknown>): Promise<WebhookResult> {
    return this.db.withWorker(ws, requestId, async (tx) => ((await this.#insertEvent(tx, ws, connectorId, eventKey, null, 'recorded', payload)) !== null ? 'recorded' : 'duplicate'));
  }

  #insertEvent(tx: Transaction<DB>, ws: string, connectorId: string, eventKey: string, requestId: string | null, outcome: PaymentEventOutcome, payload: Record<string, unknown>): Promise<string | null> {
    return insertPaymentEvent(tx, ws, connectorId, eventKey, requestId, outcome, payload);
  }

  async #process(
    tx: Transaction<DB>,
    p: { ws: string; connectorId: string; provider: PaymentProvider; eventKey: string; mapped: MappedPaymentEvent; chain: { depth: number; rootRunId: string | null }; verified: Verification; refund: RefundVerification },
  ): Promise<WebhookResult> {
    const { ws, connectorId, mapped } = p;
    // lock the request first (`finish` of a create locks it the same way): everything below is serialised per request
    const cur = (await this.#find(tx, ws, connectorId, mapped, REQUEST_COLUMNS, true)) as PaymentRequestRow | undefined;

    // The event row goes in BEFORE any state change (spec order). Its unique key is the dedupe: a conflict means another delivery
    // already stored (and applied) this event, so nothing below runs. Concurrent identical deliveries serialise on the request
    // lock (or on the key's unique index when there is no request): exactly one stores, the others answer duplicate.
    const store = (outcome: PaymentEventOutcome): Promise<string | null> => this.#insertEvent(tx, ws, connectorId, p.eventKey, cur?.id ?? null, outcome, mapped.payload);
    const noticeTarget = { workspaceId: ws, tableId: cur?.table_id ?? null, rowId: cur?.row_id ?? null };

    // a refund event for a refund of this connector: the event is stored first (the dedupe), then the provider's report settles the row
    // through the same settler the reconcile job uses; a lookup that did not answer never gets here (`receive` refuses the delivery for a redelivery)
    if (mapped.refund && p.refund.kind === 'cashfree_refused') return this.#cashfreeRefundFailed(tx, p, cur, p.refund.reason, noticeTarget);
    if (mapped.refund && p.refund.kind === 'cashfree') return this.#applyCashfreeRefund(tx, p, p.refund.refund, cur);
    if (mapped.refund && p.refund.kind !== 'none') {
      const rf = p.refund;
      const outcome: PaymentEventOutcome = rf.kind === 'pending' ? 'pending' : rf.kind === 'report' ? 'applied' : 'recorded';
      if ((await this.#insertEvent(tx, ws, connectorId, p.eventKey, rf.requestId, outcome, mapped.payload)) === null) return 'duplicate';
      if (rf.kind === 'report') await this.refunds.settle(tx, ws, connectorId, p.provider, rf.rowId, { kind: 'report', report: rf.report });
      return outcome;
    }
    // events that carry no status (failed attempts, refunds, disputes, anything unknown) are recorded, never applied
    if (mapped.status === null) return (await store(mapped.outcome ?? 'recorded')) === null ? 'duplicate' : (mapped.outcome ?? 'recorded');
    if (!cur) return (await store('unmatched')) === null ? 'duplicate' : 'unmatched';

    // CE-L5e: a QR has no unique reference at the provider, so a second QR can carry our reference (twin creates, a lagging list). An event
    // for a QR other than the one this request is bound to is recorded and never applied: its money is not this request's to count.
    if (p.provider === 'razorpay' && mapped.providerId?.startsWith('qr_')) {
      const bound = await tx.selectFrom('payment_requests').select('provider_id').where('workspace_id', '=', ws).where('id', '=', cur.id).executeTakeFirst();
      if (bound?.provider_id && bound.provider_id !== mapped.providerId) {
        if ((await store('unmatched')) === null) return 'duplicate';
        await this.writeBack.notify(tx, noticeTarget, 'Payment to an unlinked QR code', 'A payment event named a QR code other than the one this request is bound to. It was recorded and not applied; a person should check the provider dashboard.');
        return 'unmatched';
      }
    }

    if (p.provider === 'cashfree' && !(await this.#terminalMatches(tx, ws, connectorId, cur, mapped))) {
      if ((await store('terminal_mismatch')) === null) return 'duplicate';
      await this.writeBack.notify(tx, noticeTarget, 'Payment event for a different terminal', 'A payment event named a terminal other than the one the request was made for. It was recorded and not applied.');
      return 'terminal_mismatch';
    }

    // A13 (fail closed): the signed order amount must equal the stored request amount before any status is applied
    if (p.provider === 'cashfree' && mapped.orderMinor !== Number(cur.amount_minor)) {
      if ((await this.#insertEvent(tx, ws, connectorId, p.eventKey, cur.id, 'recorded', { ...mapped.payload, detail: 'amount_mismatch' })) === null) return 'duplicate';
      await this.writeBack.notify(tx, noticeTarget, 'Payment event with a different amount', 'A payment event carried an order amount that differs from the request. It was recorded and not applied.');
      return 'recorded';
    }

    if (p.verified.kind === 'pending') return (await store('pending')) === null ? 'duplicate' : 'pending';
    const v = p.verified.kind === 'verified' ? p.verified : null;
    // verified: the provider's status and amount decide, not the body's
    return this.applier.apply(tx, {
      ws,
      connectorId,
      eventKey: p.eventKey,
      cur,
      status: v ? v.status : mapped.status,
      paidMinor: v ? v.paidMinor : mapped.paidMinor,
      payload: mapped.payload,
      chain: p.chain,
      now: this.now(),
      recordStale: true,
      ...(v ? { capture: { provider: p.provider, cfg: v.cfg, payments: v.payments } } : {}),
    });
  }

  /**
   * PAY-GAP-7: the provider's refund is reversed in the ledger. The event is stored first (the dedupe); only a SUCCESS refund posts, last,
   * inside a savepoint: a real conflict (the refund would exceed the capture, another request's payment, a different amount) rolls
   * the event back, stores `ledger_failed:<event>` and notifies. A payment that is not in the ledger YET (its own event waits for reconcile)
   * is transient: `queue_backpressure` leaves the transaction, nothing is stored and the provider redelivers. `refundCaptured` is idempotent per refund id.
   */
  async #applyCashfreeRefund(
    tx: Transaction<DB>,
    p: { ws: string; connectorId: string; provider: PaymentProvider; eventKey: string; mapped: MappedPaymentEvent },
    refund: CashfreeRefund,
    cur: PaymentRequestRow | undefined,
  ): Promise<WebhookResult> {
    const { ws, connectorId } = p;
    if (!cur) return (await this.#insertEvent(tx, ws, connectorId, p.eventKey, null, 'unmatched', p.mapped.payload)) === null ? 'duplicate' : 'unmatched';
    if (refund.status !== 'processed') {
      return (await this.#insertEvent(tx, ws, connectorId, p.eventKey, cur.id, 'recorded', { ...p.mapped.payload, detail: `refund_${refund.status}` })) === null ? 'duplicate' : 'recorded';
    }
    const ctx: TenantContext = { workspaceId: ws, requestId: `refund:${refund.id}`, actor: SYSTEM_ACTOR };
    await sql`savepoint wb_cashfree_refund`.execute(tx);
    const mark = afterCommitMark(tx);
    try {
      if ((await this.#insertEvent(tx, ws, connectorId, p.eventKey, cur.id, 'applied', p.mapped.payload)) === null) {
        await sql`release savepoint wb_cashfree_refund`.execute(tx);
        return 'duplicate';
      }
      await this.ledger.refundCaptured(tx, ctx, { connectorId, provider: p.provider, requestId: cur.id, paymentId: refund.paymentId, refundId: refund.id, amountMinor: refund.amountMinor });
      await sql`release savepoint wb_cashfree_refund`.execute(tx);
      return 'applied';
    } catch (err) {
      if (!(err instanceof PlatformError) || err.code === 'queue_backpressure') throw err; // a transient database error is the delivery's to retry, not a refusal to record
      await sql`rollback to savepoint wb_cashfree_refund`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      const reason = String((err.details as { reason?: string } | undefined)?.reason ?? err.code).slice(0, 80);
      this.#log.error(`ledger reversal of refund ${refund.id} of payment request ${cur.id} refused: ${reason}`);
      return this.#cashfreeRefundFailed(tx, p, cur, reason, { workspaceId: ws, tableId: cur.table_id, rowId: cur.row_id });
    }
  }

  /** A refund the ledger could not take (or whose lookup was refused for good): `ledger_failed:<event>` is stored and the managers are told. */
  async #cashfreeRefundFailed(
    tx: Transaction<DB>,
    p: { ws: string; connectorId: string; eventKey: string; mapped: MappedPaymentEvent },
    cur: PaymentRequestRow | undefined,
    reason: string,
    target: { workspaceId: string; tableId: string | null; rowId: string | null },
  ): Promise<WebhookResult> {
    if (!cur) return (await this.#insertEvent(tx, p.ws, p.connectorId, p.eventKey, null, 'unmatched', p.mapped.payload)) === null ? 'duplicate' : 'unmatched';
    if ((await this.#insertEvent(tx, p.ws, p.connectorId, `ledger_failed:${p.eventKey}`, cur.id, 'ledger_failed', { detail: reason })) === null) return 'duplicate';
    await this.writeBack.notify(tx, target, 'Refund could not be posted to the ledger', 'A refund was made at the provider but the ledger refused to record it. Check the payment in the ledger and the provider dashboard.');
    return 'ledger_failed';
  }

  /**
   * A Cashfree request is bound to the terminal it was made for. The event must name that same `cf_terminal_id`; an absent or
   * different one (or a request whose terminal was deleted) fails closed. The phone is compared only when both sides have one.
   */
  async #terminalMatches(tx: Transaction<DB>, ws: string, connectorId: string, cur: PaymentRequestRow, mapped: MappedPaymentEvent): Promise<boolean> {
    if (cur.terminal_id === null || mapped.terminalId === null) return false;
    const t = await tx
      .selectFrom('payment_terminals')
      .select(['cf_terminal_id', 'phone'])
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('id', '=', cur.terminal_id)
      .executeTakeFirst();
    if (!t || t.cf_terminal_id !== mapped.terminalId) return false;
    const storedPhone = (t.phone ?? '').replace(/\D/g, '');
    if (mapped.terminalPhone !== null && storedPhone !== '' && !storedPhone.endsWith(mapped.terminalPhone) && !mapped.terminalPhone.endsWith(storedPhone)) return false;
    return true;
  }
}
