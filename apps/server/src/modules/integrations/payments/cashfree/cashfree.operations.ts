import { PaymentWriteBack } from '../writeback';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { ExecuteResult, PaymentStatus } from '@wb/types';
import type { Transaction } from 'kysely';
import type { HttpResult } from '../../../../common/http/transport';
import { PlatformError } from '../../../../common/errors';
import type { DB } from '../../../../db/schema.generated';
import { AccessService } from '../../../access/access.service';
import { TableCatalog } from '../../../tables/table-catalog';
import type { FinishRetry } from '../../../jobs/finish-retry';
import type { ResponseClass } from '../../classify';
import type { GuardedTransport, NativeCallContext, NativeInput, NativeOperation } from '../../native-operation.port';
import { minorToRupees, parseRupeesMinor } from '../money';
import { NativeOperationRegistry } from '../native-operations';
import { CONTACT_RE, DUPLICATE_UNRESOLVED, EXPIRY_MARGIN_SECONDS, MIN_AMOUNT_MINOR, MIN_EXPIRY_MINUTES, iso, loadPaymentRequest, providerFailure, requireRequest, type StoredPaymentRequest, EMAIL_RE, bad, is2xx, isObj, ok, only, parseJson, refFingerprint, refuse, synth, text, transportFailure, uuidInput, type Customer } from '../operation-kit';
import { cashfreeIdempotencyKey, newProviderReference } from '../reference';
import { ledgerConfigOf } from '../payment-ledger';
import { assertRowLinkage } from '../row-linkage';
import { idOf, parseOrderPayments, parseOrderRefunds } from './cashfree.shapes';

export { idOf };
import { applyStatus } from '../status';

// Track H Task 6: the Cashfree native operations (terminal QR). Shapes are from Cashfree's public docs (verified 2026-09-30)
// EXCEPT where this file says UNVERIFIED (assumptions A4-A8, A16-A17 of track-h-saas.md and A-PG2-1 below; they need the sandbox credentials the
// human holds and must be confirmed by a smoke run before go-live):
//   A4   terminal lookup `GET /terminal/{cf_terminal_id}` and the field names of its answer (see cashfree.terminals.service.ts)
//   A5   `GET /orders/{order_id}` -> `order_status` (ACTIVE | PAID | EXPIRED | TERMINATED); terminate = `PATCH /orders/{order_id}`
//        `{order_status: 'TERMINATED'}`; no partial payments on a terminal order (Q3), so PAID means the whole order amount
//   A6   where the `upi://` intent comes from: here `payment_url` of `POST /terminal/transactions` when it starts with `upi:`
//   A7   `x-ratelimit-retry` is integer seconds (read by the executor's performCall, not here)
//   A16  `order_amount` as a JSON number (built from the exact rupee string); a string if the sandbox shows that is accepted
//   A17  the minimum order expiry (15 minutes) and the 409 status of a duplicate `order_id`
//   A-PG2-1  `GET /orders/{order_id}/payments` answers a JSON list of `{cf_payment_id, payment_status: 'SUCCESS' | ..., payment_amount}`
//        with the amount in rupees (PAY-GAP-2). It supplies
//        the payment id the ledger is keyed on. No sandbox credentials were available: confirm the shape in the smoke run before go-live
//
// Every operation is a `NativeOperation` (02 §13.3): `prepare` (DB), `perform` (HTTP only), `finish` (DB). Nothing here sees the
// client id or the secret: the guarded transport authenticates (x-client-id / x-client-secret) and pins x-api-version.
//
// create_terminal_qr is composite. (1) POST /orders, (2) POST /terminal/transactions. Both bodies are computed from stored
// values only (the order id, the amount, the stored expiry, the terminal fields AS THEY WERE at the first attempt, the stored
// customer and note; the terminal's reference, id and phone live in the request's `customer` jsonb under RLS), so an attempt and
// its retry send the same bytes even if a sync changed the terminal in between: Cashfree can 422 an idempotent retry whose body
// differs. The base64 QR image of step 2 is never stored.
//
// An earlier attempt whose outcome may be unknown (the row is `creating`) never lets the provider's answer to a repeat be misread:
// the order is looked up BEFORE the POST, and again after any 409 or any 400/422 on a repeat. A lookup is three-valued
// (found / none / failed): `none` only on a definitive answer (2xx with no such order, or 404 `order_not_found`); a failed lookup
// proves nothing, so the row stays `creating` (a person or the reconcile job resolves it) and the call answers with the lookup's
// own class (429 retryable, anything else unknown). Terminal import/sync (REST, manager-only) are not rate limited here: the
// limiter is keyed by an integration operation row and these are not operations (documented in the Task 6 Ledger).
//
// Failure classes (human decision 2026-10-01): a 502/504 on create order or create QR is `unknown`, never auto-retried (the
// request may already have been applied); a read (fetch) or a state change that is safe to repeat (terminate) keeps 502/504 retryable.

const PROVIDER = 'cashfree';
/** 10^10 rupees: at most 13 significant digits, so the numeric `order_amount` literal is exact (A16). */
const MAX_AMOUNT_MINOR = 1_000_000_000_000;
export const MAX_EXPIRY_MINUTES = 24 * 60;
export const DEFAULT_EXPIRY_MINUTES = 30;
const MAX_REFERENCE = 200;
const MAX_NAME = 100;
const MAX_NOTE = 200;
const MIN_NOTE = 3;
const CUSTOMER_ID_RE = /^[A-Za-z0-9_-]{1,50}$/;
// ---- provider mapping -------------------------------------------------------------------------------------------------

/** Cashfree's order status to ours; null for a status we do not know (A5). */
export function mapOrderStatus(s: unknown): PaymentStatus | null {
  switch (typeof s === 'string' ? s.toUpperCase() : '') {
    case 'ACTIVE':
      return 'created';
    case 'PAID':
      return 'paid';
    case 'EXPIRED':
      return 'expired';
    case 'TERMINATED':
      return 'cancelled';
    default:
      return null;
  }
}

function errorOf(res: HttpResult): { code: string | null; message: string | null } {
  const body = parseJson(res.text);
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return isObj(body) ? { code: str(body.code), message: str(body.message) } : { code: null, message: null };
}

/** A duplicate `order_id` (A17: HTTP 409; the error code is matched too in case the status differs). */
export function isDuplicateOrder(res: HttpResult): boolean {
  if (res.status === 409) return true;
  if (res.status !== 400 && res.status !== 422) return false;
  return /order_already_exists|order_id_already_exists/i.test(errorOf(res).code ?? '');
}

// ---- input ------------------------------------------------------------------------------------------------------------

interface StoredCustomer extends Customer {
  /** `order_note`: stored so every retry sends the same one */
  note?: string;
  /** the terminal fields of the order body as of the first attempt (replayed verbatim by every retry) */
  terminal?: TerminalWire;
}

export interface QrInput {
  reference: string;
  terminalId: string;
  amountMinor: number;
  customer: StoredCustomer & { id: string; contact: string };
  note: string | undefined;
  expiresInMinutes: number;
}

const QR_KEYS = ['reference', 'terminalId', 'amountMinor', 'customer', 'note', 'expiresInMinutes', 'currency'] as const;

/** Validates `create_terminal_qr` before anything is stored or sent. */
export function parseQrInput(raw: NativeInput): QrInput {
  const key = 'create_terminal_qr';
  only(key, raw, QR_KEYS);
  if (raw.currency !== undefined && raw.currency !== 'INR') throw new PlatformError('unsupported_currency', 'Only INR payments are supported', { currency: typeof raw.currency === 'string' ? raw.currency.slice(0, 8) : null });
  const reference = text(key, raw.reference, '/reference', MAX_REFERENCE) as string;
  const terminalId = uuidInput(key, raw.terminalId, '/terminalId', 'a terminal id');
  const amountMinor = raw.amountMinor;
  if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor)) throw bad(key, '/amountMinor', 'must be an integer number of paise');
  if (amountMinor < MIN_AMOUNT_MINOR) throw bad(key, '/amountMinor', `must be at least ${MIN_AMOUNT_MINOR} paise`);
  if (amountMinor > MAX_AMOUNT_MINOR) throw bad(key, '/amountMinor', `must be at most ${MAX_AMOUNT_MINOR} paise`);

  if (!isObj(raw.customer)) throw bad(key, '/customer', 'is required and must be an object');
  const cIn = raw.customer;
  for (const k of Object.keys(cIn)) if (!['id', 'phone', 'name', 'email'].includes(k)) throw bad(key, `/customer/${k}`, `unknown input ${k}`);
  const id = text(key, cIn.id, '/customer/id', 50) as string;
  if (!CUSTOMER_ID_RE.test(id)) throw bad(key, '/customer/id', 'may only contain letters, digits, _ and -');
  const phone = text(key, cIn.phone, '/customer/phone', 20) as string;
  if (!CONTACT_RE.test(phone)) throw bad(key, '/customer/phone', 'is not a valid phone number');
  const customer: QrInput['customer'] = { id, contact: phone.replace(/[ -]/g, '') };
  const name = text(key, cIn.name, '/customer/name', MAX_NAME, false);
  const email = text(key, cIn.email, '/customer/email', MAX_NAME, false);
  if (name) customer.name = name;
  if (email) {
    if (!EMAIL_RE.test(email)) throw bad(key, '/customer/email', 'is not a valid email address');
    customer.email = email;
  }

  const note = text(key, raw.note, '/note', MAX_NOTE, false);
  if (note !== undefined && note.length < MIN_NOTE) throw bad(key, '/note', `must be at least ${MIN_NOTE} characters`);

  let expiresInMinutes = DEFAULT_EXPIRY_MINUTES;
  if (raw.expiresInMinutes !== undefined) {
    if (typeof raw.expiresInMinutes !== 'number' || !Number.isSafeInteger(raw.expiresInMinutes)) throw bad(key, '/expiresInMinutes', 'must be an integer number of minutes');
    if (raw.expiresInMinutes < MIN_EXPIRY_MINUTES || raw.expiresInMinutes > MAX_EXPIRY_MINUTES) throw bad(key, '/expiresInMinutes', `must be from ${MIN_EXPIRY_MINUTES} minutes to ${MAX_EXPIRY_MINUTES} minutes`);
    expiresInMinutes = raw.expiresInMinutes;
  }
  return { reference, terminalId, amountMinor, customer, note, expiresInMinutes };
}

/** What identifies the payer for the reference-conflict check (the note is not part of it: the stored one wins). */
const stableCashfreeCustomer = (c: StoredCustomer): string => JSON.stringify([c.id ?? null, c.name ?? null, c.email ?? null, c.contact ?? null]);

// ---- wire bodies ------------------------------------------------------------------------------------------------------

/** The terminal fields of the order body, persisted with the request at its first attempt. */
export interface TerminalWire {
  terminalRef: string;
  cfTerminalId: string;
  phone: string | null;
}

/** ISO 8601 without milliseconds (`2026-10-02T10:20:12Z`). */
const isoSeconds = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** `order_amount` from the exact rupee string: a numeric literal (never `minor / 100`). If the sandbox wants a string, return `minorToRupees(...)` here (A16). */
export function orderAmount(amountMinor: number): number {
  return Number(minorToRupees(amountMinor));
}

export interface OrderBodyInput {
  providerReference: string;
  requestId: string;
  amountMinor: number;
  expiresAt: Date;
  customer: StoredCustomer;
}

/** Step 1 body. A pure function of stored values, so every attempt of one request sends the same bytes. */
export function orderBody(r: OrderBodyInput, t: TerminalWire): Record<string, unknown> {
  const c = r.customer;
  return {
    order_id: r.providerReference,
    order_amount: orderAmount(r.amountMinor),
    order_currency: 'INR',
    customer_details: {
      customer_id: c.id,
      customer_phone: c.contact,
      ...(c.name ? { customer_name: c.name } : {}),
      ...(c.email ? { customer_email: c.email } : {}),
    },
    order_expiry_time: isoSeconds(r.expiresAt),
    order_note: c.note ?? defaultNote(r.providerReference),
    order_tags: { wb_request: r.requestId },
    terminal: {
      terminal_type: 'AGENT',
      terminal_id: t.terminalRef,
      cf_terminal_id: t.cfTerminalId,
      ...(t.phone ? { terminal_phone_no: t.phone } : {}),
    },
  };
}

const defaultNote = (providerReference: string): string => `Payment ${providerReference}`;

/** Step 2 body. */
export function qrBody(cfOrderId: string, cfTerminalId: string): Record<string, unknown> {
  return { cf_order_id: cfOrderId, cf_terminal_id: cfTerminalId, payment_method: 'QR_CODE' };
}

// ---- storage ----------------------------------------------------------------------------------------------------------

type StoredRequest = StoredPaymentRequest<StoredCustomer>;

const qrOutput = (r: StoredRequest) => ({ requestId: r.id, status: r.status, qrUrl: r.qr_url, paymentUrl: r.payment_url, expiresAt: iso(r.expires_at) });

/** Cashfree's answer to a failed exchange (see `providerFailure`). */
const failure = (ctx: NativeCallContext, res: HttpResult, wireIdempotent: boolean, customer: Customer = {}): ExecuteResult | FinishRetry =>
  providerFailure('Cashfree', (r) => errorOf(r).message, ctx, res, wireIdempotent, customer);

// ---- the operations ---------------------------------------------------------------------------------------------------

interface CreateState {
  requestId: string;
  providerReference: string;
  terminal: TerminalWire;
  orderBody: Record<string, unknown>;
  customer: StoredCustomer;
  /** an earlier attempt exists (the row was `creating` before this call): the order may already be there */
  retry: boolean;
  /** the order's `cf_order_id`: from the stored request (a resumed one) or set by `perform` as soon as step 1 is known */
  cfOrderId: string | null;
  /** which call produced the last exchange */
  lastStep?: 'order' | 'qr';
  /** step 1 was refused as a duplicate order and the order could not be shown (the lookup failed or found none) */
  duplicateUnresolved?: boolean;
  /** the lookup after the refusal did not work (its status; null: no answer): nothing is known about the order */
  lookupFailed?: { status: number | null };
}

type Lookup = { kind: 'found'; cfOrderId: string } | { kind: 'none' } | { kind: 'failed'; status: number | null };

/** The class of a lookup that did not work: 429 asks for a retry, anything else is unknown (the order may exist). */
const lookupClass = (status: number | null): ResponseClass => (status === 429 ? 'retryable' : 'unknown');

/** The payments (or refunds) call of an order failed in a way that may pass (429, 5xx, no answer): a retryable refusal, or a job retry. */
function transientCall(ctx: NativeCallContext, res: HttpResult | null, what: 'payments' | 'refunds'): ExecuteResult | FinishRetry {
  if (ctx.context === 'post_action') return { retryInSeconds: 1 };
  return refuse(res === null ? `Cashfree did not answer the ${what} request; try again` : `Cashfree could not list the order's ${what} right now (HTTP ${res.status}); try again`, 'retryable', res?.status ?? null);
}

@Injectable()
export class CashfreeOperations implements OnModuleInit {
  constructor(
    private readonly registry: NativeOperationRegistry,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
    private readonly writeBack: PaymentWriteBack,
  ) {}

  onModuleInit(): void {
    for (const op of this.operations()) this.registry.register(op);
  }

  operations(): NativeOperation[] {
    return [this.#createQr(), this.#fetch(), this.#terminate()];
  }

  #assertRowLinkage(tx: Transaction<DB>, ctx: NativeCallContext): Promise<void> {
    return assertRowLinkage(tx, ctx, this.access, this.catalog);
  }

  #createQr(): NativeOperation {
    const key = 'create_terminal_qr';
    return {
      provider: PROVIDER,
      key,
      readOnly: false,
      ledgerInputs: (raw) => ({
        reference: refFingerprint(raw.reference),
        terminalId: typeof raw.terminalId === 'string' ? raw.terminalId.slice(0, 40) : null,
        amountMinor: typeof raw.amountMinor === 'number' ? raw.amountMinor : null,
        expiresInMinutes: typeof raw.expiresInMinutes === 'number' ? raw.expiresInMinutes : null,
      }),
      prepare: async (tx, ctx, raw) => {
        const input = parseQrInput(raw);
        await this.#assertRowLinkage(tx, ctx);
        const ws = ctx.tenant.workspaceId;
        // the terminal must be this connector's own, in this workspace (another tenant's or connector's is 404)
        const t = await tx
          .selectFrom('payment_terminals')
          .select(['id', 'terminal_ref', 'cf_terminal_id', 'phone', 'status', 'type'])
          .where('workspace_id', '=', ws)
          .where('connector_id', '=', ctx.connector.id)
          .where('id', '=', input.terminalId)
          .executeTakeFirst();
        if (!t) throw new PlatformError('not_found', 'Not found');
        const terminal: TerminalWire = { terminalRef: t.terminal_ref, cfTerminalId: t.cf_terminal_id, phone: t.phone };
        // the terminal fields are stored with the request at its first attempt: every retry replays them, whatever a sync changes later
        const stored: StoredCustomer = { ...input.customer, ...(input.note ? { note: input.note } : {}), terminal };
        const conflict = (row: StoredRequest): boolean =>
          row.amount_minor !== input.amountMinor ||
          row.terminal_id !== t.id ||
          row.table_id !== (ctx.rowRef?.tableId ?? null) ||
          row.row_id !== (ctx.rowRef?.rowId ?? null) ||
          stableCashfreeCustomer(row.customer) !== stableCashfreeCustomer(input.customer);
        const reuse = async (row: StoredRequest): Promise<{ state: unknown; skip?: ExecuteResult } | null> => {
          if (conflict(row)) throw new PlatformError('payment_reference_conflict', 'This reference was already used for a different payment', { reference: input.reference });
          if (row.status === 'error') return { state: null, skip: refuse('This payment request is in an error state and needs a person to resolve it; use a new reference for a new QR') };
          if (row.status !== 'creating') return { state: null, skip: ok(qrOutput(row)) };
          return null;
        };
        // an existing request answers first (a replay needs no active terminal); only work that would go out needs one
        const existing = await loadPaymentRequest<StoredCustomer>(tx, ws, ctx.connector.id, { reference: input.reference });
        if (existing) {
          const r = await reuse(existing);
          if (r) return r;
        }
        // only a terminal a lookup that carried type AND status confirmed (import or sync) takes a QR: the qrcodes fallback knows neither
        if (t.type !== 'AGENT') {
          throw new PlatformError('invalid_config', 'The terminal is not a confirmed AGENT terminal; sync it from the Cashfree dashboard data first', { type: t.type });
        }
        if (typeof t.status !== 'string' || t.status.toUpperCase() !== 'ACTIVE') {
          throw new PlatformError('terminal_not_active', 'The terminal is not active; activate it in the Cashfree dashboard and sync it', { status: t.status });
        }
        let inserted = false;
        if (!existing) {
          // the caller's reference is the idempotency key: insert once, otherwise load what a concurrent twin inserted
          const ins = await tx
            .insertInto('payment_requests')
            .values({
              workspace_id: ws,
              connector_id: ctx.connector.id,
              reference: input.reference,
              provider_reference: newProviderReference(),
              amount_minor: input.amountMinor,
              allow_partial: false, // a terminal request is never partial (Q3)
              // a margin on top (the stored value is what every retry sends), capped at the provider's maximum
              expires_at: new Date(Date.now() + Math.min(input.expiresInMinutes * 60 + EXPIRY_MARGIN_SECONDS, MAX_EXPIRY_MINUTES * 60) * 1000),
              terminal_id: t.id,
              table_id: ctx.rowRef?.tableId ?? null,
              row_id: ctx.rowRef?.rowId ?? null,
              run_id: ctx.runId ?? null,
              customer: JSON.stringify(stored),
            })
            .onConflict((oc) => oc.columns(['workspace_id', 'connector_id', 'reference']).doNothing())
            .returning('id')
            .execute();
          inserted = ins.length > 0;
        }
        const row = await loadPaymentRequest<StoredCustomer>(tx, ws, ctx.connector.id, { reference: input.reference });
        if (!row) throw new PlatformError('internal', 'Internal error');
        if (!existing) {
          const r = await reuse(row);
          if (r) return r;
        }
        const expiresAt = row.expires_at as Date; // set at insert (with the margin), never changed by this operation
        const state: CreateState = {
          requestId: row.id,
          providerReference: row.provider_reference,
          terminal,
          customer: row.customer,
          retry: !inserted,
          cfOrderId: row.provider_id,
          orderBody: orderBody({ providerReference: row.provider_reference, requestId: row.id, amountMinor: row.amount_minor, expiresAt, customer: row.customer }, row.customer.terminal ?? terminal),
        };
        return { state };
      },
      // `perform` records its progress on `state` (memory only; `finish` receives the same object), so a failed or aborted
      // step 2 still lets `finish` store the order id and the retry resume with step 2 alone
      perform: async (st, http) => {
        const state = st as CreateState;
        if (state.cfOrderId === null) {
          state.lastStep = 'order';
          // an earlier attempt may have gone through (a lost answer): look first, so nothing the provider says to a repeat can be misread
          if (state.retry) {
            const pre = await this.#findOrder(http, state.providerReference).catch((): Lookup => ({ kind: 'failed', status: null }));
            if (pre.kind === 'found') state.cfOrderId = pre.cfOrderId;
          }
          if (state.cfOrderId === null) {
            const res = await http.send({ method: 'POST', path: '/orders', headers: { 'x-idempotency-key': cashfreeIdempotencyKey(state.requestId, 'order') }, body: state.orderBody });
            if (is2xx(res)) {
              const body = parseJson(res.text);
              const id = isObj(body) ? idOf(body.cf_order_id) : null;
              if (id === null) return { kind: 'response', result: res, data: state };
              state.cfOrderId = id;
            } else {
              // a duplicate order proves the order exists; on a repeat any 400/422 may be a different complaint raised before the
              // duplicate check. Either way: look, adopt, never create a second one.
              const duplicate = isDuplicateOrder(res);
              if (!duplicate && !(state.retry && (res.status === 400 || res.status === 422))) return { kind: 'response', result: res, data: state };
              const found = await this.#findOrder(http, state.providerReference);
              if (found.kind !== 'found') {
                // `failed`: nothing is known and the request stays `creating`; `none`: a duplicate that cannot be shown is final,
                // a plain rejection is a real rejection (`finish` decides)
                state.duplicateUnresolved = duplicate;
                if (found.kind === 'failed') state.lookupFailed = { status: found.status };
                return { kind: 'response', result: res, data: state };
              }
              state.cfOrderId = found.cfOrderId;
            }
          }
        }
        state.lastStep = 'qr';
        const res2 = await http.send({
          method: 'POST',
          path: '/terminal/transactions',
          headers: { 'x-idempotency-key': cashfreeIdempotencyKey(state.requestId, 'qr') },
          body: qrBody(state.cfOrderId, state.terminal.cfTerminalId),
        });
        return { kind: 'response', result: res2, data: state };
      },
      finish: async (tx, ctx, st, result) => {
        const state = st as CreateState;
        const ws = ctx.tenant.workspaceId;
        // step 1 may have succeeded although a later call failed: keep the order id so the retry resumes
        if (state.cfOrderId !== null) {
          await tx.updateTable('payment_requests').set({ provider_id: state.cfOrderId }).where('workspace_id', '=', ws).where('id', '=', state.requestId).where('provider_id', 'is', null).execute();
        }
        if (result.kind === 'error') return transportFailure(ctx, result);
        const res = result.result;
        if (!is2xx(res)) {
          if (state.duplicateUnresolved) {
            // remembered for the reconcile job (Task 8): such a row is resolved by lookup, a new reference is never minted for it
            await tx
              .insertInto('payment_events')
              .values({ workspace_id: ws, connector_id: ctx.connector.id, event_key: `create:duplicate_unresolved:${state.requestId}`, request_id: state.requestId, outcome: 'recorded', payload: JSON.stringify({ reason: DUPLICATE_UNRESOLVED }) })
              .onConflict((oc) => oc.columns(['workspace_id', 'connector_id', 'event_key']).doNothing())
              .execute();
          }
          if (state.lookupFailed) {
            // the provider may or may not have the order and we could not tell: the row stays `creating`, never `error`
            const cls = lookupClass(state.lookupFailed.status);
            if (cls === 'retryable' && ctx.context === 'post_action') return { retryInSeconds: 1 };
            const at = state.lookupFailed.status === null ? 'no answer' : `HTTP ${state.lookupFailed.status}`;
            return refuse(`Cashfree could not confirm whether the order exists (${at}); the outcome is unknown and the request stays pending`, cls, state.lookupFailed.status);
          }
          if (state.duplicateUnresolved) {
            // a definitive "no such order" yet the provider calls the order id used: final, for a person
            await tx.updateTable('payment_requests').set({ status: 'error' }).where('workspace_id', '=', ws).where('id', '=', state.requestId).where('status', '=', 'creating').execute();
            return refuse('Cashfree reports this order as already used but it could not be found; a person must resolve it', 'permanent', res.status);
          }
          // the provider rejected the order itself and (on a repeat) has no such order: this reference will not succeed as it is.
          // (A rejected step 2 leaves the request `creating` with its order id: the same reference resumes.)
          if ((res.status === 400 || res.status === 422) && state.lastStep === 'order') {
            await tx.updateTable('payment_requests').set({ status: 'error' }).where('workspace_id', '=', ws).where('id', '=', state.requestId).where('status', '=', 'creating').execute();
          }
          return failure(ctx, res, false, state.customer);
        }
        if (state.lastStep === 'order') return refuse('Cashfree answered without an order id; the outcome is unknown', 'unknown', res.status);
        const body = parseJson(res.text);
        if (!isObj(body) || idOf(body.cf_payment_id) === null) return refuse('Cashfree answered without a payment id; the outcome is unknown', 'unknown', res.status);
        // the base64 `qrcode` image is NOT read, stored or returned (size; it is regenerable). Only the upi:// intent (A6) is kept.
        const link = typeof body.payment_url === 'string' ? body.payment_url : null;
        const qrUrl = link !== null && /^upi:\/\//i.test(link) && link.length <= 2000 ? link : null;
        const payUrl = link !== null && /^https:\/\//i.test(link) && link.length <= 2000 ? link : null;
        const cur = await loadPaymentRequest<StoredCustomer>(tx, ws, ctx.connector.id, { id: state.requestId }, true);
        if (!cur) return refuse('The payment request no longer exists', 'permanent');
        // EXPLICIT EXCEPTION to the monotonic rules (status.ts keeps `created` after `creating` only): a concurrent twin may have
        // marked the row `error` while this call was creating the order. An order and QR the provider confirmed ARE the request.
        const status = cur.status === 'creating' || cur.status === 'error' ? applyStatus('creating', 'created', 0, cur.amount_minor, false).status : cur.status;
        await tx
          .updateTable('payment_requests')
          .set({ provider_id: cur.provider_id ?? state.cfOrderId, qr_url: cur.qr_url ?? qrUrl, payment_url: cur.payment_url ?? payUrl, status })
          .where('workspace_id', '=', ws)
          .where('id', '=', state.requestId)
          .execute();
        // the https payment URL (when the provider gives one) goes into the bound row's column once (Q4)
        if (cur.payment_url === null && payUrl !== null) await this.writeBack.onCreated(tx, ws, ctx.connector.id, state.requestId, payUrl);
        const fresh = await loadPaymentRequest<StoredCustomer>(tx, ws, ctx.connector.id, { id: state.requestId });
        return ok(qrOutput(fresh as StoredRequest));
      },
    };
  }

  /**
   * Looks an order up by our `order_id` (A5). `none` ONLY on a definitive answer: 404 with code `order_not_found`; the order id
   * of a 2xx answer must be ours. Any other answer (429, 5xx, other 404, an unreadable body) is `failed`: it proves nothing about
   * whether the order exists. A transport failure rejects (the caller decides).
   */
  async #findOrder(http: GuardedTransport, providerReference: string): Promise<Lookup> {
    const res = await this.#lookupOrder(http, providerReference);
    if (is2xx(res)) {
      const body = parseJson(res.text);
      const id = isObj(body) && body.order_id === providerReference ? idOf(body.cf_order_id) : null;
      return id !== null ? { kind: 'found', cfOrderId: id } : { kind: 'failed', status: res.status };
    }
    if (res.status === 404 && /order_not_found/i.test(errorOf(res).code ?? '')) return { kind: 'none' };
    return { kind: 'failed', status: res.status };
  }

  /** Reads an order by our `order_id` (A5). */
  async #lookupOrder(http: GuardedTransport, providerReference: string): Promise<HttpResult> {
    return http.send({ method: 'GET', path: `/orders/${encodeURIComponent(providerReference)}` });
  }

  #fetch(): NativeOperation {
    const key = 'fetch_order';
    return {
      provider: PROVIDER,
      key,
      readOnly: true,
      ledgerInputs: (raw) => ({ requestId: typeof raw.requestId === 'string' ? raw.requestId.slice(0, 40) : null }),
      prepare: async (tx, ctx, raw) => {
        only(key, raw, ['requestId', 'refunds']);
        if (raw.refunds !== undefined && typeof raw.refunds !== 'boolean') throw bad(key, '/refunds', 'must be true or false');
        const r = await requireRequest<StoredCustomer>(tx, ctx, key, raw.requestId);
        // PAY-GAP-7 (3): only a connector that posts to the ledger needs the order's payments, so only its lookup depends on that call
        const pc = await tx.selectFrom('payment_connectors').select('config').where('workspace_id', '=', ctx.tenant.workspaceId).where('connector_id', '=', ctx.connector.id).executeTakeFirst();
        return { state: { providerReference: r.provider_reference, amountMinor: r.amount_minor, customer: r.customer, ledger: ledgerConfigOf(pc?.config) !== null, refunds: raw.refunds === true } };
      },
      perform: async (st, http) => {
        const { providerReference: ref, ledger, refunds } = st as { providerReference: string; ledger: boolean; refunds?: boolean };
        const result = await this.#lookupOrder(http, ref);
        // A-PG2-1: only a PAID order is asked for its payments (the ledger needs their ids); a failed call is "no payments", never a failure
        const body = is2xx(result) ? parseJson(result.text) : null;
        if (refunds === true) {
          // PAY-GAP-7 (2): the refund lookup of a webhook: the order's refunds instead of its payments, whatever the order status
          if (!is2xx(result)) return { kind: 'response', result };
          const list = await http.send({ method: 'GET', path: `/orders/${encodeURIComponent(ref)}/refunds` }).catch((): null => null);
          return { kind: 'response', result, data: { refundsRes: list } };
        }
        if (!isObj(body) || mapOrderStatus(body.order_status) !== 'paid') return { kind: 'response', result };
        if (!ledger) return { kind: 'response', result };
        const payments = await http.send({ method: 'GET', path: `/orders/${encodeURIComponent(ref)}/payments` }).catch((): null => null);
        return { kind: 'response', result, data: { payments } };
      },
      finish: async (_tx, ctx, st, result) => {
        const state = st as { amountMinor: number; customer: StoredCustomer; providerReference: string; ledger: boolean; refunds?: boolean };
        if (result.kind === 'error') return transportFailure(ctx, result);
        // a definitive 'no such order' (404 order_not_found) is an answer, not a failure: reconcile resolves a `creating` request by it
        if (result.result.status === 404 && /order_not_found/i.test(errorOf(result.result).code ?? '')) return ok({ found: false, status: null, amountPaidMinor: 0 });
        if (!is2xx(result.result)) return failure(ctx, result.result, true, state.customer);
        const body = parseJson(result.result.text);
        const status = isObj(body) ? mapOrderStatus(body.order_status) : null;
        if (!isObj(body) || status === null) return refuse('Cashfree answered with a status this platform does not know', 'permanent', result.result.status);
        // the answer must be about the order asked for; another order's status proves nothing (a failed lookup, never applied)
        if (body.order_id !== state.providerReference) return refuse('Cashfree answered about a different order; the outcome is unknown', 'unknown', result.result.status);
        // PAY-GAP-7 (4): INR only. An order in another currency is refused with a code before anything is read as money.
        if (body.order_currency !== undefined && body.order_currency !== 'INR') return refuse('unsupported_currency: the order is not in INR; only INR is supported', 'permanent', result.result.status);
        // A13: when the answer carries an order_amount it must be this request's amount; otherwise the lookup proves nothing about it
        if (body.order_amount !== undefined && parseRupeesMinor(body.order_amount) !== state.amountMinor) return refuse('Cashfree answered with a different order amount; the outcome is unknown', 'unknown', result.result.status);
        // a terminal order is never partially paid (Q3, A5): PAID is the whole amount
        const out = { found: true, status, amountPaidMinor: status === 'paid' ? state.amountMinor : 0, providerId: idOf(body.cf_order_id) };
        if (state.refunds === true) {
          const refundsRes = (result.data as { refundsRes?: HttpResult | null } | undefined)?.refundsRes ?? null;
          if (refundsRes === null) return transientCall(ctx, null, 'refunds');
          if (!is2xx(refundsRes)) return refundsRes.status === 429 || refundsRes.status >= 500 ? transientCall(ctx, refundsRes, 'refunds') : failure(ctx, refundsRes, true, state.customer);
          const list = parseOrderRefunds(refundsRes);
          if (list.kind === 'refused') return refuse(list.message, 'permanent', refundsRes.status);
          return ok({ ...out, refunds: list.value });
        }
        if (status !== 'paid') return ok(out);
        // A-PG2-1 / PAY-GAP-7: the payments answer is read by the shape parser; anything but the documented shape is a refusal, never a guess
        if (!state.ledger) return ok(out);
        const paymentsRes = (result.data as { payments?: HttpResult | null } | undefined)?.payments ?? null;
        // PAY-GAP-7 (3): a 429, a 5xx or a rejected call is TRANSIENT: a retryable refusal (a job retries, a webhook stores the event
        // `pending`, reconcile asks again), not "no payments" and not a ledger problem. Any other non-2xx is a hard failure.
        if (paymentsRes === null) return transientCall(ctx, null, 'payments');
        if (!is2xx(paymentsRes)) return paymentsRes.status === 429 || paymentsRes.status >= 500 ? transientCall(ctx, paymentsRes, 'payments') : failure(ctx, paymentsRes, true, state.customer);
        const parsed = parseOrderPayments(paymentsRes, state.amountMinor);
        if (parsed.kind === 'refused') return refuse(parsed.message, 'permanent', paymentsRes.status);
        return ok({ ...out, payments: parsed.value });
      },
    };
  }

  #terminate(): NativeOperation {
    const key = 'terminate_order';
    return {
      provider: PROVIDER,
      key,
      readOnly: false,
      ledgerInputs: (raw) => ({ requestId: typeof raw.requestId === 'string' ? raw.requestId.slice(0, 40) : null }),
      prepare: async (tx, ctx, raw) => {
        only(key, raw, ['requestId']);
        const r = await requireRequest<StoredCustomer>(tx, ctx, key, raw.requestId);
        if (r.status === 'cancelled') return { state: null, skip: ok({ status: 'cancelled' }) };
        // a `creating` request that already has its order (step 2 failed or is unknown) has an ACTIVE order that must be closable
        const open = r.status === 'created' || (r.status === 'creating' && r.provider_id !== null);
        if (!open) throw new PlatformError('conflict', r.status === 'creating' ? 'The order is not created yet' : `A payment request that is ${r.status} cannot be terminated`, { status: r.status });
        return { state: { requestId: r.id, providerReference: r.provider_reference, customer: r.customer } };
      },
      perform: async (st, http) => {
        const state = st as { providerReference: string };
        const path = `/orders/${encodeURIComponent(state.providerReference)}`;
        const res = await http.send({ method: 'PATCH', path, body: { order_status: 'TERMINATED' } });
        if (is2xx(res) || (res.status !== 400 && res.status !== 409 && res.status !== 422)) return { kind: 'response', result: res };
        // a refusal may mean it is already terminated (a lost answer earlier): look before reporting a failure
        const now = await this.#lookupOrder(http, state.providerReference);
        const body = is2xx(now) ? parseJson(now.text) : null;
        return isObj(body) && mapOrderStatus(body.order_status) === 'cancelled' ? { kind: 'response', result: synth(200, body) } : { kind: 'response', result: res };
      },
      finish: async (tx, ctx, st, result) => {
        const state = st as { requestId: string; customer: StoredCustomer };
        if (result.kind === 'error') return transportFailure(ctx, result);
        if (!is2xx(result.result)) return failure(ctx, result.result, true, state.customer);
        const body = parseJson(result.result.text);
        if (!isObj(body) || mapOrderStatus(body.order_status) !== 'cancelled') return refuse('Cashfree did not confirm the termination', 'permanent', result.result.status);
        const ws = ctx.tenant.workspaceId;
        const cur = await loadPaymentRequest<StoredCustomer>(tx, ws, ctx.connector.id, { id: state.requestId }, true);
        if (!cur) return refuse('The payment request no longer exists', 'permanent');
        const next = applyStatus(cur.status, 'cancelled', 0, cur.amount_minor, false);
        if (next.changed) await tx.updateTable('payment_requests').set({ status: next.status }).where('workspace_id', '=', ws).where('id', '=', cur.id).execute();
        return ok({ status: next.status });
      },
    };
  }
}
