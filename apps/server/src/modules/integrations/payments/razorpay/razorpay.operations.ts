import { PaymentWriteBack } from '../writeback';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { ExecuteResult, PaymentStatus } from '@wb/types';
import type { Transaction } from 'kysely';
import type { HttpResult } from '../../../../common/http/transport';
import { PlatformError } from '../../../../common/errors';
import { ENV, type Env } from '../../../../config/env';
import type { DB } from '../../../../db/schema.generated';
import { AccessService } from '../../../access/access.service';
import { TableCatalog } from '../../../tables/table-catalog';
import type { FinishRetry } from '../../../jobs/finish-retry';
import type { ResponseClass } from '../../classify';
import type { GuardedTransport, NativeCallContext, NativeInput, NativeOperation, NativeResult } from '../../native-operation.port';
import { NativeOperationRegistry } from '../native-operations';
import { CONTACT_RE, DUPLICATE_UNRESOLVED, EXPIRY_MARGIN_SECONDS, MIN_AMOUNT_MINOR, MIN_EXPIRY_MINUTES, iso, loadPaymentRequest, providerFailure, requireRequest, type StoredPaymentRequest, EMAIL_RE, bad, is2xx, isObj, ok, only, parseJson, redactProviderText, refFingerprint, refuse, stableCustomer, synth, text, transportFailure, type Customer } from '../operation-kit';
import { newProviderReference } from '../reference';
import { assertRowLinkage } from '../row-linkage';
import { isQrId, isQrReference, mapQrStatus, newQrReference, qrAsLink, qrCreateBody, qrNotesRef } from './razorpay.qr';
import { applyStatus } from '../status';

// Track H Task 5: the Razorpay native operations (payment links). Wire shapes: track-h-saas.md Task 5; the unverified
// ones are assumptions A1 (cancel), A2 (resend), A3 (lookup by reference_id), A10-style payload paths for the link entity.
//
// Every operation is a `NativeOperation` (02 §13.3): `prepare` (DB), `perform` (HTTP only), `finish` (DB). Pre-call refusals
// are thrown from `prepare` as `PlatformError`s (execute and forms return them with their status; a post-action treats them
// as permanent). Nothing here sees the key or the secret: the guarded transport authenticates.

const PROVIDER = 'razorpay';
export const MAX_EXPIRY_MINUTES = 183 * 24 * 60; // ~6 months
export const DEFAULT_EXPIRY_MINUTES = 1440;
const MAX_DESCRIPTION = 2048;
const MAX_REFERENCE = 200;
const MAX_TEXT = 200;
const MAX_QR_NAME = 80;
const MAX_QR_DESCRIPTION = 255;

// ---- provider mapping -------------------------------------------------------------------------------------------------

const LINK_STATUSES: ReadonlySet<string> = new Set(['created', 'partially_paid', 'paid', 'expired', 'cancelled']);

/** Razorpay's payment-link status to ours (the names are the same); null for a status we do not know. */
export function mapLinkStatus(s: unknown): PaymentStatus | null {
  return typeof s === 'string' && LINK_STATUSES.has(s) ? (s as PaymentStatus) : null;
}

interface RazorpayLink {
  id?: unknown;
  short_url?: unknown;
  status?: unknown;
  expire_by?: unknown;
  amount?: unknown;
  amount_paid?: unknown;
  reference_id?: unknown;
  payments?: unknown;
  currency?: unknown;
}

/** Paise paid so far: the sum of the captured `payments[]` when the link carries them, else `amount_paid`. */
export function paidMinorOf(link: RazorpayLink): number {
  if (Array.isArray(link.payments)) {
    let sum = 0;
    for (const p of link.payments as { amount?: unknown; status?: unknown }[]) {
      if (p && typeof p.amount === 'number' && Number.isSafeInteger(p.amount) && p.amount > 0 && p.status === 'captured') sum += p.amount;
    }
    return sum;
  }
  return typeof link.amount_paid === 'number' && Number.isSafeInteger(link.amount_paid) && link.amount_paid > 0 ? link.amount_paid : 0;
}

/** The captured payments of a link, each with its provider id and amount in paise (what the ledger posts, one entry per id). */
export function capturedPayments(link: RazorpayLink): { id: string; amountMinor: number }[] {
  // only INR links post (the ledger bucket is INR); a link in another currency yields nothing, which the coverage check refuses
  if (!Array.isArray(link.payments) || link.currency !== 'INR') return [];
  const out = new Map<string, number>();
  for (const p of link.payments as { payment_id?: unknown; id?: unknown; amount?: unknown; status?: unknown }[]) {
    const id = typeof p?.payment_id === 'string' ? p.payment_id : typeof p?.id === 'string' ? p.id : null;
    if (id === null || !/^[A-Za-z0-9_]{3,64}$/.test(id)) continue;
    if (typeof p.amount === 'number' && Number.isSafeInteger(p.amount) && p.amount > 0 && p.status === 'captured') out.set(id, p.amount);
  }
  return [...out].map(([id, amountMinor]) => ({ id, amountMinor }));
}

function errorOf(res: HttpResult): { code: string | null; field: string | null; description: string | null } {
  const body = parseJson(res.text);
  const e = isObj(body) && isObj(body.error) ? body.error : null;
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return { code: str(e?.code), field: str(e?.field), description: str(e?.description) };
}

/** A duplicate `reference_id`: matched on the error field, the documented text only when the field is missing. */
export function isDuplicateReference(res: HttpResult): boolean {
  if (res.status !== 400) return false;
  const e = errorOf(res);
  if (e.field !== null) return e.field === 'reference_id';
  return /already (attempted|exists)/i.test(e.description ?? '');
}

export { redactProviderText };

// ---- input ------------------------------------------------------------------------------------------------------------

export interface CreateInput {
  reference: string;
  amountMinor: number;
  description: string;
  customer: Customer;
  notify: { sms: boolean; email: boolean };
  allowPartial: boolean;
  minFirstPartialMinor: number | undefined;
  expiresInMinutes: number;
  callbackUrl: string | undefined;
}

const CREATE_KEYS = ['reference', 'amountMinor', 'description', 'customer', 'notify', 'allowPartial', 'minFirstPartialMinor', 'expiresInMinutes', 'callbackUrl', 'currency'] as const;

/** Validates `create_payment_link` before anything is stored or sent. `callbackOrigins`: the per-connector allowlist. */
export function parseCreateInput(raw: NativeInput, env: Pick<Env, 'BUILDER_URL'>, callbackOrigins: readonly string[]): CreateInput {
  const key = 'create_payment_link';
  only(key, raw, CREATE_KEYS);
  if (raw.currency !== undefined && raw.currency !== 'INR') throw new PlatformError('unsupported_currency', 'Only INR payments are supported', { currency: typeof raw.currency === 'string' ? raw.currency.slice(0, 8) : null });
  const reference = text(key, raw.reference, '/reference', MAX_REFERENCE) as string;
  const amountMinor = raw.amountMinor;
  if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor)) throw bad(key, '/amountMinor', 'must be an integer number of paise');
  if (amountMinor < MIN_AMOUNT_MINOR) throw bad(key, '/amountMinor', `must be at least ${MIN_AMOUNT_MINOR} paise`);
  const description = text(key, raw.description, '/description', MAX_DESCRIPTION) as string;

  const cIn = raw.customer ?? {};
  if (!isObj(cIn)) throw bad(key, '/customer', 'must be an object');
  for (const k of Object.keys(cIn)) if (!['name', 'email', 'contact'].includes(k)) throw bad(key, `/customer/${k}`, `unknown input ${k}`);
  const customer: Customer = {};
  const name = text(key, cIn.name, '/customer/name', MAX_TEXT, false);
  const email = text(key, cIn.email, '/customer/email', MAX_TEXT, false);
  const contact = text(key, cIn.contact, '/customer/contact', 20, false);
  if (name) customer.name = name;
  if (email) {
    if (!EMAIL_RE.test(email)) throw bad(key, '/customer/email', 'is not a valid email address');
    customer.email = email;
  }
  if (contact) {
    if (!CONTACT_RE.test(contact)) throw bad(key, '/customer/contact', 'is not a valid phone number');
    customer.contact = contact;
  }

  let notify: { sms: boolean; email: boolean };
  if (raw.notify === undefined || raw.notify === null) {
    notify = { sms: customer.contact !== undefined, email: customer.email !== undefined };
  } else {
    if (!isObj(raw.notify)) throw bad(key, '/notify', 'must be an object');
    for (const k of Object.keys(raw.notify)) if (k !== 'sms' && k !== 'email') throw bad(key, `/notify/${k}`, `unknown input ${k}`);
    for (const k of ['sms', 'email'] as const) if (raw.notify[k] !== undefined && typeof raw.notify[k] !== 'boolean') throw bad(key, `/notify/${k}`, 'must be a boolean');
    notify = { sms: raw.notify.sms === true, email: raw.notify.email === true };
    if (notify.sms && customer.contact === undefined) throw bad(key, '/notify/sms', 'needs customer.contact');
    if (notify.email && customer.email === undefined) throw bad(key, '/notify/email', 'needs customer.email');
  }

  if (raw.allowPartial !== undefined && typeof raw.allowPartial !== 'boolean') throw bad(key, '/allowPartial', 'must be a boolean');
  const allowPartial = raw.allowPartial === true;
  let minFirstPartialMinor: number | undefined;
  if (raw.minFirstPartialMinor !== undefined) {
    if (typeof raw.minFirstPartialMinor !== 'number' || !Number.isSafeInteger(raw.minFirstPartialMinor)) throw bad(key, '/minFirstPartialMinor', 'must be an integer number of paise');
    if (!allowPartial) throw bad(key, '/minFirstPartialMinor', 'needs allowPartial');
    minFirstPartialMinor = raw.minFirstPartialMinor;
  }
  if (allowPartial) {
    if (minFirstPartialMinor === undefined) throw bad(key, '/minFirstPartialMinor', 'is required with allowPartial');
    if (minFirstPartialMinor < MIN_AMOUNT_MINOR || minFirstPartialMinor >= amountMinor) throw bad(key, '/minFirstPartialMinor', `must be at least ${MIN_AMOUNT_MINOR} and below the amount`);
  }

  let expiresInMinutes = DEFAULT_EXPIRY_MINUTES;
  if (raw.expiresInMinutes !== undefined) {
    if (typeof raw.expiresInMinutes !== 'number' || !Number.isSafeInteger(raw.expiresInMinutes)) throw bad(key, '/expiresInMinutes', 'must be an integer number of minutes');
    if (raw.expiresInMinutes < MIN_EXPIRY_MINUTES || raw.expiresInMinutes > MAX_EXPIRY_MINUTES) throw bad(key, '/expiresInMinutes', `must be from ${MIN_EXPIRY_MINUTES} minutes to about 6 months`);
    expiresInMinutes = raw.expiresInMinutes;
  }

  let callbackUrl: string | undefined;
  if (raw.callbackUrl !== undefined && raw.callbackUrl !== null) {
    const u = text(key, raw.callbackUrl, '/callbackUrl', 2000) as string;
    let origin: string;
    try {
      const parsed = new URL(u);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('scheme');
      origin = parsed.origin;
    } catch {
      throw new PlatformError('invalid_url', 'callbackUrl must be an http(s) URL');
    }
    const allowed = new Set([new URL(env.BUILDER_URL).origin, ...callbackOrigins]);
    if (!allowed.has(origin)) throw new PlatformError('invalid_url', 'callbackUrl must be on the builder origin or one of the connector\'s allowed origins');
    callbackUrl = u;
  }

  return { reference, amountMinor, description, customer, notify, allowPartial, minFirstPartialMinor, expiresInMinutes, callbackUrl };
}

/** The `Razorpay` body of a create. `expireBy` and `providerReference` are fixed at the first attempt, so a retry sends the same. */
export function createBody(i: CreateInput, providerReference: string, expireBy: number): Record<string, unknown> {
  return {
    amount: i.amountMinor,
    currency: 'INR',
    reference_id: providerReference,
    description: i.description,
    ...(Object.keys(i.customer).length > 0 ? { customer: i.customer } : {}),
    notify: i.notify,
    reminder_enable: true,
    expire_by: expireBy,
    ...(i.allowPartial ? { accept_partial: true, first_min_partial_amount: i.minFirstPartialMinor } : {}),
    ...(i.callbackUrl ? { callback_url: i.callbackUrl, callback_method: 'get' } : {}),
  };
}

// ---- results ----------------------------------------------------------------------------------------------------------

type StoredRequest = StoredPaymentRequest;

const createOutput = (r: StoredRequest) => ({ requestId: r.id, status: r.status, paymentUrl: r.payment_url, expiresAt: iso(r.expires_at) });

const qrOutput = (r: StoredRequest) => ({ requestId: r.id, status: r.status, qrUrl: r.qr_url, paymentUrl: r.payment_url, expiresAt: iso(r.expires_at) });

/** Validates `create_qr_code`: the link's reference, amount, description, customer and expiry, with no partial pay, notify or callback (a QR has none). */
export function parseQrCreateInput(raw: NativeInput, env: Pick<Env, 'BUILDER_URL'>): { input: CreateInput; name: string } {
  const key = 'create_qr_code';
  only(key, raw, ['reference', 'amountMinor', 'description', 'customer', 'expiresInMinutes', 'name', 'currency']);
  const { name: rawName, ...rest } = raw;
  const input = parseCreateInput(rest, env, []);
  if (input.description.length > MAX_QR_DESCRIPTION) throw bad(key, '/description', `must be at most ${MAX_QR_DESCRIPTION} characters`);
  const name = (text(key, rawName, '/name', MAX_QR_NAME, false) as string | undefined) || 'Payment';
  return { input, name };
}

type Lookup = { kind: 'found'; link: RazorpayLink } | { kind: 'none' } | { kind: 'failed'; res: HttpResult };

/**
 * Looks a link up by our `reference_id` (A3). `none` ONLY when the provider answered 2xx and has no such link; any other
 * answer (429, 5xx, an unreadable body) is `failed`: it proves nothing about whether the link exists.
 */
async function findByProviderReference(http: GuardedTransport, providerReference: string): Promise<Lookup> {
  const res = await http.send({ method: 'GET', path: '/payment_links/', query: { reference_id: providerReference } });
  if (!is2xx(res)) return { kind: 'failed', res };
  const body = parseJson(res.text);
  if (!isObj(body) || !Array.isArray(body.payment_links)) return { kind: 'failed', res };
  const link = (body.payment_links as RazorpayLink[]).find((l) => isObj(l) && l.reference_id === providerReference && typeof l.id === 'string');
  return link ? { kind: 'found', link } : { kind: 'none' };
}

/** What a lookup tells the reconcile job beyond the status: the provider's id, the pay URL and the expiry (no contact data, no body). */
function lookupFacts(l: RazorpayLink): { providerId: string | null; paymentUrl: string | null; expiresAt: string | null; payments: { id: string; amountMinor: number }[] } {
  return {
    payments: capturedPayments(l),
    providerId: typeof l.id === 'string' ? l.id : null,
    paymentUrl: typeof l.short_url === 'string' ? l.short_url : null,
    expiresAt: typeof l.expire_by === 'number' && l.expire_by > 0 ? new Date(l.expire_by * 1000).toISOString() : null,
  };
}

// ---- QR codes (CE-L5e): reads of a QR come back in the shape of a link, so the status and ledger code below is shared ----

/** A QR and its payments as a link-shaped 200. Any other answer (a failed read of either) is returned as it came: it proves nothing. */
async function readQr(http: GuardedTransport, id: string): Promise<HttpResult> {
  const path = `/payments/qr_codes/${encodeURIComponent(id)}`;
  const res = await http.send({ method: 'GET', path });
  if (!is2xx(res)) return res;
  const qr = parseJson(res.text);
  if (!isObj(qr)) return synth(200, { id, status: null });
  const pays = await http.send({ method: 'GET', path: `${path}/payments` });
  if (!is2xx(pays)) return pays;
  const body = parseJson(pays.text);
  if (!isObj(body) || !Array.isArray(body.items)) return synth(502, { error: { description: 'unreadable QR payments' } });
  const link = qrAsLink(qr, body.items, true);
  // a state we cannot name (a closed code with no reason before its close_by) is not an answer: soft and retryable, never a permanent refusal
  if (link.status === null) return synth(503, { error: { description: 'The QR code state is not yet known' } });
  return synth(200, link);
}

const QR_PAGE = 100;
const QR_MAX_PAGES = 50;
/** The list is newest first, so a QR is looked for in a window around the request row first (our QR was made at or soon after it), then in everything since. */
const QR_WINDOW_MARGIN_S = 10 * 60;
const QR_NEAR_WINDOW_S = 60 * 60;
const QR_CLOCK_MARGIN_S = 5 * 60;

type QrLookup = { kind: 'found'; qr: Record<string, unknown> } | { kind: 'none' } | { kind: 'failed'; res: HttpResult };

/** One window of the list (`from`..`to`, seconds), paged until a short page. `capped` when the page limit ended it with a full page. */
async function scanQrs(http: GuardedTransport, ref: string, from: number, to: number | null): Promise<{ matches: Record<string, unknown>[]; capped: boolean } | { failed: HttpResult }> {
  const matches: Record<string, unknown>[] = [];
  for (let page = 0; page < QR_MAX_PAGES; page++) {
    const query: Record<string, string> = { from: String(from), count: String(QR_PAGE), skip: String(page * QR_PAGE) };
    if (to !== null) query.to = String(to);
    const res = await http.send({ method: 'GET', path: '/payments/qr_codes', query });
    if (!is2xx(res)) return { failed: res };
    const body = parseJson(res.text);
    if (!isObj(body) || !Array.isArray(body.items)) return { failed: res };
    for (const q of body.items as unknown[]) if (isObj(q) && qrNotesRef(q) === ref && typeof q.id === 'string') matches.push(q);
    if (body.items.length < QR_PAGE) return { matches, capped: false };
  }
  return { matches, capped: true };
}

/**
 * Looks a QR up by our `notes.wb_ref` (a QR has no unique reference, so this is the only handle). The list is newest first and can be long, so
 * it is read in everything since the request row was made, or (for a row more than an hour old) first in the hour after it was made, then everything since it. `none` ONLY
 * when a window was read to its end with no match; a window longer than QR_MAX_PAGES pages with no match is `failed` (unknown), so the caller
 * never creates a second QR on a guess. Several matches (a twin from a lost answer) resolve to the oldest, the one an earlier call would have bound.
 */
async function findQrByReference(http: GuardedTransport, ref: string, createdAt: Date): Promise<QrLookup> {
  const from = Math.max(0, Math.floor(createdAt.getTime() / 1000) - QR_WINDOW_MARGIN_S);
  const nearTo = Math.floor(createdAt.getTime() / 1000) + QR_NEAR_WINDOW_S;
  const oldest = (ms: Record<string, unknown>[]): Record<string, unknown> => {
    const created = (q: Record<string, unknown>): number => (typeof q.created_at === 'number' ? q.created_at : Number.MAX_SAFE_INTEGER);
    return ms.reduce((x, y) => (created(y) < created(x) ? y : x));
  };
  const finish = (r: Awaited<ReturnType<typeof scanQrs>>): QrLookup => {
    if ('failed' in r) return { kind: 'failed', res: r.failed };
    if (r.matches.length > 0) return { kind: 'found', qr: oldest(r.matches) };
    return r.capped ? { kind: 'failed', res: synth(502, { error: { description: 'QR code list too long to search' } }) } : { kind: 'none' };
  };
  // The near window is used only once it is well past (the app, database and provider clocks may differ by seconds): a `to` in the future is never
  // sent, and a window that has not closed is not trusted to say "none". Until then the open scan (everything since) is the one definitive read.
  if (Math.floor(Date.now() / 1000) < nearTo + QR_CLOCK_MARGIN_S) return finish(await scanQrs(http, ref, from, null));
  const near = await scanQrs(http, ref, from, nearTo);
  if ('failed' in near) return { kind: 'failed', res: near.failed };
  if (near.matches.length > 0) return { kind: 'found', qr: oldest(near.matches) };
  // nothing in the near window (a row retried after more than an hour, or a near window too long to read): everything since
  return finish(await scanQrs(http, ref, from, null));
}

/** The class of a lookup that did not work: 429 asks for a retry, anything else is unknown (the link may exist). */
const lookupClass = (res: HttpResult): ResponseClass => (res.status === 429 ? 'retryable' : 'unknown');

/** Razorpay's answer to a failed exchange (see `providerFailure`). */
const failure = (ctx: NativeCallContext, res: HttpResult, wireIdempotent: boolean, customer: Customer = {}): ExecuteResult | FinishRetry =>
  providerFailure('Razorpay', (r) => errorOf(r).description, ctx, res, wireIdempotent, customer);

// ---- the operations ---------------------------------------------------------------------------------------------------

interface CreateState {
  requestId: string;
  providerReference: string;
  body: Record<string, unknown>;
  customer: Customer;
  /** an earlier attempt exists (the row was `creating` before this call): the link may already be there */
  retry: boolean;
  createdAt?: Date;
  adopted?: boolean;
  duplicateUnresolved?: boolean;
  lookupFailed?: HttpResult;
}

@Injectable()
export class RazorpayOperations implements OnModuleInit {
  constructor(
    private readonly registry: NativeOperationRegistry,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
    @Inject(ENV) private readonly env: Env,
    private readonly writeBack: PaymentWriteBack,
  ) {}

  onModuleInit(): void {
    for (const op of this.operations()) this.registry.register(op);
  }

  operations(): NativeOperation[] {
    return [this.#create(), this.#createQr(), this.#fetch(), this.#cancel(), this.#resend(), this.#find()];
  }

  #assertRowLinkage(tx: Transaction<DB>, ctx: NativeCallContext): Promise<void> {
    return assertRowLinkage(tx, ctx, this.access, this.catalog);
  }

  async #callbackOrigins(tx: Transaction<DB>, ctx: NativeCallContext): Promise<string[]> {
    const r = await tx.selectFrom('payment_connectors').select('config').where('workspace_id', '=', ctx.tenant.workspaceId).where('connector_id', '=', ctx.connector.id).executeTakeFirst();
    const list = isObj(r?.config) ? (r?.config as Record<string, unknown>).callbackOrigins : undefined;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  }

  #create(): NativeOperation {
    return {
      provider: PROVIDER,
      key: 'create_payment_link',
      readOnly: false,
      ledgerInputs: (raw) => ({
        reference: refFingerprint(raw.reference),
        amountMinor: typeof raw.amountMinor === 'number' ? raw.amountMinor : null,
        allowPartial: raw.allowPartial === true,
        expiresInMinutes: typeof raw.expiresInMinutes === 'number' ? raw.expiresInMinutes : null,
      }),
      prepare: async (tx, ctx, raw) => {
        const input = parseCreateInput(raw, this.env, await this.#callbackOrigins(tx, ctx));
        await this.#assertRowLinkage(tx, ctx);
        const ws = ctx.tenant.workspaceId;
        // a margin on top (the stored value is what every retry sends), capped at the provider's maximum
        const expiresAt = new Date(Date.now() + Math.min(input.expiresInMinutes * 60 + EXPIRY_MARGIN_SECONDS, MAX_EXPIRY_MINUTES * 60) * 1000);
        // the caller's reference is the idempotency key: insert once, otherwise load what is there
        const inserted = await tx
          .insertInto('payment_requests')
          .values({
            workspace_id: ws,
            connector_id: ctx.connector.id,
            reference: input.reference,
            provider_reference: newProviderReference(),
            amount_minor: input.amountMinor,
            allow_partial: input.allowPartial,
            expires_at: expiresAt,
            table_id: ctx.rowRef?.tableId ?? null,
            row_id: ctx.rowRef?.rowId ?? null,
            run_id: ctx.runId ?? null,
            customer: JSON.stringify(input.customer),
          })
          .onConflict((oc) => oc.columns(['workspace_id', 'connector_id', 'reference']).doNothing())
          .returning('id')
          .execute();
        const row = await loadPaymentRequest(tx, ws, ctx.connector.id, { reference: input.reference });
        if (!row) throw new PlatformError('internal', 'Internal error');
        if (isQrReference(row.provider_reference) || row.amount_minor !== input.amountMinor || row.allow_partial !== input.allowPartial || stableCustomer(row.customer) !== stableCustomer(input.customer) ||
          row.table_id !== (ctx.rowRef?.tableId ?? null) || row.row_id !== (ctx.rowRef?.rowId ?? null)) {
          throw new PlatformError('payment_reference_conflict', 'This reference was already used for a different payment', { reference: input.reference });
        }
        if (row.status === 'error') return { state: null, skip: refuse('This payment request is in an error state and needs a person to resolve it; use a new reference for a new link') };
        if (row.status !== 'creating') return { state: null, skip: ok(createOutput(row)) };
        const expireBy = Math.floor((row.expires_at ?? expiresAt).getTime() / 1000);
        const state: CreateState = { requestId: row.id, providerReference: row.provider_reference, body: createBody(input, row.provider_reference, expireBy), customer: input.customer, retry: inserted.length === 0 };
        return { state };
      },
      perform: async (st, http) => {
        const state = st as CreateState;
        const adopt = (link: RazorpayLink): NativeResult => ({ kind: 'response', result: synth(200, link), data: { ...state, adopted: true } });
        // an earlier attempt may have gone through (a lost answer): look first, so nothing the provider says to a repeat can be misread
        if (state.retry) {
          const pre = await findByProviderReference(http, state.providerReference).catch((): Lookup => ({ kind: 'failed', res: synth(0, null) }));
          if (pre.kind === 'found') return adopt(pre.link);
        }
        const res = await http.send({ method: 'POST', path: '/payment_links/', body: state.body });
        if (is2xx(res)) return { kind: 'response', result: res, data: state };
        // a duplicate reference_id proves the link exists; on a repeat any 400/422 may be a different complaint the provider
        // raised before it got to the duplicate check. Either way: look, adopt, never create a second one.
        const duplicate = isDuplicateReference(res);
        if (!duplicate && !(state.retry && (res.status === 400 || res.status === 422))) return { kind: 'response', result: res, data: state };
        const found = await findByProviderReference(http, state.providerReference);
        if (found.kind === 'found') return adopt(found.link);
        // the lookup itself failed: nothing is known, the request stays `creating` (a person or reconcile resolves it by lookup)
        if (found.kind === 'failed') return { kind: 'response', result: res, data: { ...state, lookupFailed: found.res, duplicateUnresolved: duplicate } };
        // a 2xx lookup with no such link: a duplicate that cannot be shown is final; a plain rejection is a real rejection
        return { kind: 'response', result: res, data: { ...state, duplicateUnresolved: duplicate } };
      },
      finish: async (tx, ctx, st, result) => {
        const state = st as CreateState;
        if (result.kind === 'error') return transportFailure(ctx, result);
        const res = result.result;
        const data = (result.data ?? state) as CreateState;
        const ws = ctx.tenant.workspaceId;
        if (!is2xx(res)) {
          if (data.duplicateUnresolved) {
            // remembered for the reconcile job (Task 8): such a row is resolved by lookup, a new reference is never minted for it
            await tx
              .insertInto('payment_events')
              .values({ workspace_id: ws, connector_id: ctx.connector.id, event_key: `create:duplicate_unresolved:${state.requestId}`, request_id: state.requestId, outcome: 'recorded', payload: JSON.stringify({ reason: DUPLICATE_UNRESOLVED }) })
              .onConflict((oc) => oc.columns(['workspace_id', 'connector_id', 'event_key']).doNothing())
              .execute();
          }
          if (data.lookupFailed) {
            // the provider may or may not have the link and we could not tell: the row stays `creating`, never `error`
            const cls = lookupClass(data.lookupFailed);
            if (cls === 'retryable' && ctx.context === 'post_action') return { retryInSeconds: 1 };
            return refuse(`Razorpay could not confirm whether the payment link exists (HTTP ${data.lookupFailed.status}); the outcome is unknown and the request stays pending`, cls, data.lookupFailed.status);
          }
          if (data.duplicateUnresolved) {
            // 2xx lookup, no such link, yet the provider calls the reference used: final, for a person
            await tx.updateTable('payment_requests').set({ status: 'error' }).where('workspace_id', '=', ws).where('id', '=', state.requestId).where('status', '=', 'creating').execute();
            return refuse('Razorpay reports this payment reference as already used but the link could not be found; a person must resolve it', 'permanent', res.status);
          }
          // the provider rejected the request itself and (on a repeat) has no link: this reference will not succeed as it is
          if (res.status === 400 || res.status === 422) {
            await tx.updateTable('payment_requests').set({ status: 'error' }).where('workspace_id', '=', ws).where('id', '=', state.requestId).where('status', '=', 'creating').execute();
          }
          return failure(ctx, res, false, state.customer);
        }
        const link = parseJson(res.text);
        if (!isObj(link) || typeof link.id !== 'string' || typeof link.short_url !== 'string') {
          return refuse('Razorpay answered without a link id; the outcome is unknown', 'unknown', res.status);
        }
        const l = link as RazorpayLink;
        const providerStatus = mapLinkStatus(l.status) ?? 'created';
        const cur = await loadPaymentRequest(tx, ws, ctx.connector.id, { id: state.requestId }, true);
        if (!cur) return refuse('The payment request no longer exists', 'permanent');
        let status = cur.status;
        let paid = cur.amount_paid_minor;
        // EXPLICIT EXCEPTION to the monotonic rules (status.ts keeps `created` after `creating` only): a concurrent twin may
        // have marked the row `error` while this call was creating the link. A link the provider confirmed IS the request.
        if (cur.status === 'creating' || cur.status === 'error') {
          const paidNow = paidMinorOf(l);
          status = applyStatus('creating', providerStatus, paidNow, cur.amount_minor, cur.allow_partial).status;
          if (status === 'creating') status = 'created';
          paid = Math.max(paid, paidNow);
        }
        const expireBy = typeof l.expire_by === 'number' && l.expire_by > 0 ? new Date(l.expire_by * 1000) : cur.expires_at;
        await tx
          .updateTable('payment_requests')
          .set({ provider_id: cur.provider_id ?? (l.id as string), payment_url: cur.payment_url ?? (l.short_url as string), expires_at: expireBy, status, amount_paid_minor: paid })
          .where('workspace_id', '=', ws)
          .where('id', '=', state.requestId)
          .execute();
        // the payment URL goes into the bound row's column once, when this call is the one that filled it (Q4)
        if (cur.payment_url === null) await this.writeBack.onCreated(tx, ws, ctx.connector.id, state.requestId, l.short_url as string);
        const fresh = await loadPaymentRequest(tx, ws, ctx.connector.id, { id: state.requestId });
        return ok(createOutput(fresh as StoredRequest));
      },
    };
  }

  #createQr(): NativeOperation {
    const key = 'create_qr_code';
    return {
      provider: PROVIDER,
      key,
      readOnly: false,
      ledgerInputs: (raw) => ({ reference: refFingerprint(raw.reference), amountMinor: typeof raw.amountMinor === 'number' ? raw.amountMinor : null, expiresInMinutes: typeof raw.expiresInMinutes === 'number' ? raw.expiresInMinutes : null }),
      prepare: async (tx, ctx, raw) => {
        const { input, name } = parseQrCreateInput(raw, this.env);
        await this.#assertRowLinkage(tx, ctx);
        const ws = ctx.tenant.workspaceId;
        const expiresAt = new Date(Date.now() + Math.min(input.expiresInMinutes * 60 + EXPIRY_MARGIN_SECONDS, MAX_EXPIRY_MINUTES * 60) * 1000);
        const inserted = await tx
          .insertInto('payment_requests')
          .values({
            workspace_id: ws,
            connector_id: ctx.connector.id,
            reference: input.reference,
            provider_reference: newQrReference(),
            amount_minor: input.amountMinor,
            allow_partial: false,
            expires_at: expiresAt,
            table_id: ctx.rowRef?.tableId ?? null,
            row_id: ctx.rowRef?.rowId ?? null,
            run_id: ctx.runId ?? null,
            customer: JSON.stringify(input.customer),
          })
          .onConflict((oc) => oc.columns(['workspace_id', 'connector_id', 'reference']).doNothing())
          .returning('id')
          .execute();
        const row = await loadPaymentRequest(tx, ws, ctx.connector.id, { reference: input.reference });
        if (!row) throw new PlatformError('internal', 'Internal error');
        // a link row and a QR row never share a reference: the other kind of request is a conflict, like any other difference
        if (!isQrReference(row.provider_reference) || row.amount_minor !== input.amountMinor || row.allow_partial || stableCustomer(row.customer) !== stableCustomer(input.customer) ||
          row.table_id !== (ctx.rowRef?.tableId ?? null) || row.row_id !== (ctx.rowRef?.rowId ?? null)) {
          throw new PlatformError('payment_reference_conflict', 'This reference was already used for a different payment', { reference: input.reference });
        }
        if (row.status === 'error') return { state: null, skip: refuse('This payment request is in an error state and needs a person to resolve it; use a new reference for a new QR code') };
        if (row.status !== 'creating') return { state: null, skip: ok(qrOutput(row)) };
        const closeBy = Math.floor((row.expires_at ?? expiresAt).getTime() / 1000);
        const state: CreateState = { requestId: row.id, providerReference: row.provider_reference, body: qrCreateBody({ amountMinor: input.amountMinor, description: input.description, name }, row.provider_reference, closeBy), customer: input.customer, retry: inserted.length === 0, createdAt: row.created_at };
        return { state };
      },
      perform: async (st, http) => {
        const state = st as CreateState;
        // a QR has no unique reference, so the provider refuses nothing on a repeat: look FIRST, and never create while the answer is unknown
        if (state.retry) {
          const pre = await findQrByReference(http, state.providerReference, state.createdAt ?? new Date(0));
          if (pre.kind === 'found') return { kind: 'response', result: synth(200, pre.qr), data: { ...state, adopted: true } };
          if (pre.kind === 'failed') return { kind: 'response', result: synth(pre.res.status === 429 ? 429 : 502, null), data: { ...state, lookupFailed: pre.res } };
        }
        const res = await http.send({ method: 'POST', path: '/payments/qr_codes', body: state.body });
        return { kind: 'response', result: res, data: state };
      },
      finish: async (tx, ctx, st, result) => {
        const state = st as CreateState;
        if (result.kind === 'error') return transportFailure(ctx, result);
        const res = result.result;
        const data = (result.data ?? state) as CreateState;
        const ws = ctx.tenant.workspaceId;
        if (data.lookupFailed) {
          const cls = lookupClass(data.lookupFailed);
          if (cls === 'retryable' && ctx.context === 'post_action') return { retryInSeconds: 1 };
          return refuse(`Razorpay could not confirm whether a QR code exists (HTTP ${data.lookupFailed.status}); the outcome is unknown and the request stays pending`, cls, data.lookupFailed.status);
        }
        if (!is2xx(res)) {
          // on a repeat the lookup found nothing, so a rejection is final for this reference; on a first attempt the row stays retryable
          if (state.retry && (res.status === 400 || res.status === 422)) {
            await tx.updateTable('payment_requests').set({ status: 'error' }).where('workspace_id', '=', ws).where('id', '=', state.requestId).where('status', '=', 'creating').execute();
          }
          return failure(ctx, res, false, state.customer);
        }
        const qr = parseJson(res.text);
        // an adopted QR must be the one we asked for: the same fixed amount, stated. A fresh create answer is ours by construction (we sent a
        // single-use fixed-amount body; the docs sample returns payment_amount but do not promise it), so only a stated different amount refuses it.
        if (isObj(qr) && (qr.payment_amount !== undefined || data.adopted === true) && qr.payment_amount !== state.body.payment_amount) {
          return refuse('Razorpay returned a QR code for another amount; the outcome is unknown', 'unknown', res.status);
        }
        if (!isObj(qr) || typeof qr.id !== 'string' || !isQrId(qr.id) || typeof qr.image_url !== 'string' || !/^https:\/\//i.test(qr.image_url) || qr.image_url.length > 2000) {
          return refuse('Razorpay answered without a QR code id and image; the outcome is unknown', 'unknown', res.status);
        }
        const cur = await loadPaymentRequest(tx, ws, ctx.connector.id, { id: state.requestId }, true);
        if (!cur) return refuse('The payment request no longer exists', 'permanent');
        let status = cur.status;
        const paid = cur.amount_paid_minor;
        // as for a link: a QR the provider confirmed IS the request, even if a concurrent twin marked the row `error`
        if (cur.status === 'creating' || cur.status === 'error') {
          // money is never taken from a create or lookup answer: it carries no captured payments (an authorized payment would count), so the
          // row is `created` and verify / reconcile read the captured payments and move it
          // (a closed code that is not `paid` has its own state: a cancelled or expired twin is not shown as a live QR)
          // money received (even if the reason is missing from the answer) keeps it `created`: verify / reconcile read the payments, and an expired row is not read again
          const received = isObj(qr) && typeof qr.payments_amount_received === 'number' ? qr.payments_amount_received : 0;
          const closed = isObj(qr) && qr.close_reason !== 'paid' && received <= 0 ? mapQrStatus(qr, 0) : null;
          status = closed === 'cancelled' || closed === 'expired' ? closed : 'created';
        }
        const closeBy = typeof qr.close_by === 'number' && qr.close_by > 0 ? new Date(qr.close_by * 1000) : cur.expires_at;
        await tx
          .updateTable('payment_requests')
          .set({ provider_id: cur.provider_id ?? qr.id, qr_url: cur.qr_url ?? qr.image_url, expires_at: closeBy, status, amount_paid_minor: paid })
          .where('workspace_id', '=', ws)
          .where('id', '=', state.requestId)
          .execute();
        // the QR image URL goes into the bound row's column once, when this call filled it
        if (cur.qr_url === null) await this.writeBack.onCreated(tx, ws, ctx.connector.id, state.requestId, qr.image_url);
        const fresh = await loadPaymentRequest(tx, ws, ctx.connector.id, { id: state.requestId });
        return ok(qrOutput(fresh as StoredRequest));
      },
    };
  }

  #fetch(): NativeOperation {
    const key = 'fetch_payment_link';
    return {
      provider: PROVIDER,
      key,
      readOnly: true,
      ledgerInputs: (raw) => ({ requestId: typeof raw.requestId === 'string' ? raw.requestId.slice(0, 40) : null }),
      prepare: async (tx, ctx, raw) => {
        only(key, raw, ['requestId']);
        const r = await requireRequest(tx, ctx, key, raw.requestId);
        return { state: { providerId: r.provider_id, providerReference: r.provider_reference, createdAt: r.created_at } };
      },
      perform: async (st, http) => {
        const state = st as { providerId: string | null; providerReference: string; createdAt: Date };
        if (isQrId(state.providerId)) return { kind: 'response', result: await readQr(http, state.providerId) };
        if (!state.providerId && isQrReference(state.providerReference)) {
          const q = await findQrByReference(http, state.providerReference, state.createdAt);
          if (q.kind === 'found') return { kind: 'response', result: await readQr(http, q.qr.id as string) };
          if (q.kind === 'failed') return { kind: 'response', result: q.res };
          return { kind: 'response', result: synth(404, { error: { description: 'No QR code was created for this request yet' } }) };
        }
        if (state.providerId) return { kind: 'response', result: await http.send({ method: 'GET', path: `/payment_links/${encodeURIComponent(state.providerId)}` }) };
        // not stored yet (a create that did not finish): look it up by our reference
        const found = await findByProviderReference(http, state.providerReference);
        if (found.kind === 'found') return { kind: 'response', result: synth(200, found.link) };
        // a failed lookup proves nothing: its own answer (429, 5xx) is reported, never a made-up 404
        if (found.kind === 'failed') return { kind: 'response', result: found.res };
        return { kind: 'response', result: synth(404, { error: { description: 'No link was created for this request yet' } }) };
      },
      finish: async (_tx, ctx, _st, result) => {
        if (result.kind === 'error') return transportFailure(ctx, result);
        if (!is2xx(result.result)) return failure(ctx, result.result, true);
        const link = parseJson(result.result.text);
        const status = isObj(link) ? mapLinkStatus(link.status) : null;
        if (!isObj(link) || status === null) return refuse('Razorpay answered with a status this platform does not know', 'permanent', result.result.status);
        return ok({ status, amountPaidMinor: paidMinorOf(link as RazorpayLink), ...lookupFacts(link as RazorpayLink) });
      },
    };
  }

  #cancel(): NativeOperation {
    const key = 'cancel_payment_link';
    return {
      provider: PROVIDER,
      key,
      readOnly: false,
      ledgerInputs: (raw) => ({ requestId: typeof raw.requestId === 'string' ? raw.requestId.slice(0, 40) : null }),
      prepare: async (tx, ctx, raw) => {
        only(key, raw, ['requestId']);
        const r = await requireRequest(tx, ctx, key, raw.requestId);
        if (r.status === 'cancelled') return { state: null, skip: ok({ status: 'cancelled' }) };
        // DECISION: only an UNPAID link is cancelled (the plan names paid as the refusal; a partially paid link has taken money, and
        // cancelling it would strand the payer's partial payment: refunds are out of scope, Q5). It is a 409 like `paid`.
        if (r.status !== 'created') throw new PlatformError('conflict', `A payment request that is ${r.status} cannot be cancelled`, { status: r.status });
        if (!r.provider_id) throw new PlatformError('conflict', 'The payment link is not created yet', { status: r.status });
        return { state: { requestId: r.id, providerId: r.provider_id } };
      },
      perform: async (st, http) => {
        const state = st as { providerId: string };
        if (isQrId(state.providerId)) {
          const closed = await http.send({ method: 'POST', path: `/payments/qr_codes/${encodeURIComponent(state.providerId)}/close` });
          // a QR answers the close with itself; a refusal may mean it is already closed by us (a lost answer earlier): look
          const asLink = (r: HttpResult): HttpResult | null => {
            const body = is2xx(r) ? parseJson(r.text) : null;
            return isObj(body) && mapQrStatus(body) === 'cancelled' ? synth(200, qrAsLink(body, [])) : null;
          };
          const direct = asLink(closed);
          if (direct) return { kind: 'response', result: direct };
          if (is2xx(closed) || closed.status !== 400) return { kind: 'response', result: closed };
          const now = await http.send({ method: 'GET', path: `/payments/qr_codes/${encodeURIComponent(state.providerId)}` });
          return { kind: 'response', result: asLink(now) ?? closed };
        }
        const path = `/payment_links/${encodeURIComponent(state.providerId)}`;
        const res = await http.send({ method: 'POST', path: `${path}/cancel` });
        if (is2xx(res) || res.status !== 400) return { kind: 'response', result: res };
        // a refusal may mean it is already cancelled (a lost answer earlier): look before reporting a failure
        const now = await http.send({ method: 'GET', path });
        const body = is2xx(now) ? parseJson(now.text) : null;
        return isObj(body) && body.status === 'cancelled' ? { kind: 'response', result: now } : { kind: 'response', result: res };
      },
      finish: async (tx, ctx, st, result) => {
        const state = st as { requestId: string };
        if (result.kind === 'error') return transportFailure(ctx, result);
        if (!is2xx(result.result)) return failure(ctx, result.result, true);
        const link = parseJson(result.result.text);
        const providerStatus = isObj(link) ? mapLinkStatus(link.status) : null;
        if (providerStatus !== 'cancelled') return refuse('Razorpay did not confirm the cancellation', 'permanent', result.result.status);
        const ws = ctx.tenant.workspaceId;
        const cur = await loadPaymentRequest(tx, ws, ctx.connector.id, { id: state.requestId }, true);
        if (!cur) return refuse('The payment request no longer exists', 'permanent');
        const next = applyStatus(cur.status, 'cancelled', 0, cur.amount_minor, cur.allow_partial);
        if (next.changed) await tx.updateTable('payment_requests').set({ status: next.status }).where('workspace_id', '=', ws).where('id', '=', cur.id).execute();
        return ok({ status: next.status });
      },
    };
  }

  #resend(): NativeOperation {
    const key = 'resend_notification';
    return {
      provider: PROVIDER,
      key,
      readOnly: false,
      ledgerInputs: (raw) => ({ requestId: typeof raw.requestId === 'string' ? raw.requestId.slice(0, 40) : null, medium: raw.medium === 'sms' || raw.medium === 'email' ? raw.medium : null }),
      prepare: async (tx, ctx, raw) => {
        only(key, raw, ['requestId', 'medium']);
        if (raw.medium !== 'sms' && raw.medium !== 'email') throw bad(key, '/medium', "must be 'sms' or 'email'");
        const r = await requireRequest(tx, ctx, key, raw.requestId);
        if ((r.status !== 'created' && r.status !== 'partially_paid') || !r.provider_id) throw new PlatformError('conflict', `A payment request that is ${r.status} cannot be notified`, { status: r.status });
        if (raw.medium === 'sms' ? !r.customer.contact : !r.customer.email) throw bad(key, '/medium', `the customer has no ${raw.medium === 'sms' ? 'contact' : 'email'}`);
        return { state: { providerId: r.provider_id, medium: raw.medium } };
      },
      perform: async (st, http) => {
        const state = st as { providerId: string; medium: string };
        return { kind: 'response', result: await http.send({ method: 'POST', path: `/payment_links/${encodeURIComponent(state.providerId)}/notify_by/${state.medium}` }) };
      },
      finish: async (_tx, ctx, _st, result) => {
        if (result.kind === 'error') return transportFailure(ctx, result);
        if (!is2xx(result.result)) return failure(ctx, result.result, false);
        return ok({ ok: true });
      },
    };
  }

  #find(): NativeOperation {
    const key = 'find_by_reference';
    return {
      provider: PROVIDER,
      key,
      readOnly: true,
      ledgerInputs: (raw) => ({ reference: refFingerprint(raw.reference) }),
      prepare: async (tx, ctx, raw) => {
        only(key, raw, ['reference']);
        const reference = text(key, raw.reference, '/reference', MAX_REFERENCE) as string;
        const r = await loadPaymentRequest(tx, ctx.tenant.workspaceId, ctx.connector.id, { reference });
        // a reference this platform never used has no link at the provider either
        if (!r) return { state: null, skip: ok({ found: false, status: null }) };
        return { state: { providerReference: r.provider_reference, createdAt: r.created_at } };
      },
      perform: async (st, http) => {
        const state = st as { providerReference: string; createdAt: Date };
        if (isQrReference(state.providerReference)) {
          const q = await findQrByReference(http, state.providerReference, state.createdAt);
          if (q.kind === 'failed') return { kind: 'response', result: q.res };
          if (q.kind === 'none') return { kind: 'response', result: synth(200, { payment_links: [] }) };
          const read = await readQr(http, q.qr.id as string);
          const link = is2xx(read) ? parseJson(read.text) : null;
          return { kind: 'response', result: isObj(link) ? synth(200, { payment_links: [{ ...link, reference_id: state.providerReference }] }) : read };
        }
        return { kind: 'response', result: await http.send({ method: 'GET', path: '/payment_links/', query: { reference_id: state.providerReference } }) };
      },
      finish: async (_tx, ctx, st, result) => {
        const state = st as { providerReference: string };
        if (result.kind === 'error') return transportFailure(ctx, result);
        if (!is2xx(result.result)) return failure(ctx, result.result, true);
        const body = parseJson(result.result.text);
        const list = isObj(body) && Array.isArray(body.payment_links) ? (body.payment_links as RazorpayLink[]) : null;
        if (list === null) return refuse('Razorpay answered in a shape this platform does not know', 'permanent', result.result.status);
        const link = list.find((l) => isObj(l) && l.reference_id === state.providerReference);
        // a link of ours without a readable id is an unreadable answer, a FAILED lookup (unknown), never "none": "none" would let a
        // create make a second link for a reference that already has one
        if (link !== undefined && typeof link.id !== 'string') return refuse('Razorpay answered with a link this platform cannot read; the outcome is unknown', 'unknown', result.result.status);
        return ok(link ? { found: true, status: mapLinkStatus(link.status), amountPaidMinor: paidMinorOf(link), ...lookupFacts(link) } : { found: false, status: null });
      },
    };
  }
}
