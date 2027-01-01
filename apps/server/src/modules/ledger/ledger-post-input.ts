import { createHash } from 'node:crypto';
import { PlatformError } from '../../common/errors';
import { canonicalJson } from '../idempotency/request-hash';

/** Most lines one entry may carry: a business event, not a bulk load. */
export const MAX_LINES = 200;
const INT64_MAX = 9223372036854775807n;
/** An integer string with no sign for zero, no leading zeros, no exponent, no separators, no fraction. */
const MINOR_UNITS_RE = /^(0|-?[1-9][0-9]{0,18})$/;
const BUCKET_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `source` lands on an immutable row, so it is bounded; it must carry references (ids), never personal data. */
export const MAX_SOURCE_BYTES = 8192;
export const MAX_REASON_LENGTH = 2000;
const EFFECTIVE_AT_MIN = Date.UTC(2000, 0, 1);
const EFFECTIVE_AT_SKEW_MS = 5 * 60 * 1000;

export interface LedgerLineInput {
  /** `ledger_accounts.key`; `@...` is a system account. */
  account: string;
  /** `ledger_buckets.key`. */
  bucket: string;
  /** Signed integer minor units as a string (`"-12345"`). Never a number, never decimal. */
  amountMinor: string;
  /** Default `INR`; must equal the bucket's currency. */
  currency?: string;
}

export type LedgerPostKind = 'posting' | 'transfer' | 'down_payment' | 'refund';
/** The one bucket a down payment may touch, and the key prefix that belongs to down payments (both ways, like `open:`). */
export const DOWN_PAYMENT_BUCKET = 'down_payment';
const DOWN_PAYMENT_KEY_PREFIX = 'dp:';
/** The key prefix that belongs to refund entries (both ways); a reversal of a refund takes `refundfail:`-style keys, which do not start with it. */
const REFUND_KEY_PREFIX = 'refund:';

export interface LedgerPostInput {
  /**
   * `posting` (default), `transfer` (one entry that moves value between accounts/buckets, tied by a transfer group) or
   * `down_payment` (money received ahead of a service, held in the `down_payment` bucket; key `dp:...`; nothing applies it
   * automatically, a later explicit entry moves it out) or `refund` (money going back out to a payer; key `refund:...`; exempt from
   * the no-negative rule; only with `internal.refund`, so never from a request).
   */
  kind?: LedgerPostKind;
  idempotencyKey: string;
  lines: LedgerLineInput[];
  /** Default now. When given it is part of the request hash. */
  effectiveAt?: Date | string;
  reason?: string;
  source?: Record<string, unknown>;
  approvedBy?: string;
  runId?: string;
  /** Set only by trusted in-process producers (payments); never copy a value of it from a request body. */
  internal?: { refund?: boolean; manual?: boolean };
}

export interface NormalizedLine {
  account: string;
  bucket: string;
  amount: bigint;
  currency: string;
}

export interface NormalizedPost {
  kind: LedgerPostKind;
  idempotencyKey: string;
  lines: NormalizedLine[];
  effectiveAt: Date | null;
  reason: string | null;
  source: Record<string, unknown>;
  approvedBy: string | null;
  runId: string | null;
  historical: boolean;
  requestHash: string;
}

/**
 * The `manual:` idempotency prefix belongs to the manual-request service, which says so with `internal.manual`; nobody else
 * can take a `manual:{id}` key. A manual entry is hashed WITHOUT `approvedBy`: the request's payload hash is computed when
 * it is filed, before anyone approves it, and the database requires the entry's request hash to equal it. The approver is
 * still recorded on the entry (`approved_by`) and the database binds it to the decider.
 */
const MANUAL_PREFIX = 'manual:';
function checkManualKey(key: string, manual: boolean | undefined): boolean {
  if (key.startsWith(MANUAL_PREFIX) !== (manual === true)) {
    throw bad('ledger_key_reserved', manual ? 'internal.manual needs a manual: key' : 'The manual: idempotency prefix is reserved for manual requests');
  }
  return manual === true;
}

/** `open:` (openings) and `openrev:` (the reversal of an opening in a recompute) keys belong to the opening service. */
const OPENING_KEY_RE = /^(open|openrev):/;
/** `hist:` keys belong to the history import (CE-L2): historical entries only, and nothing else may take the prefix. */
export const HISTORY_KEY_PREFIX = 'hist:';
const HISTORICAL_MIN = Date.UTC(1970, 0, 1);

const bad = (reason: string, message: string, extra: Record<string, unknown> = {}): PlatformError =>
  new PlatformError('validation_failed', message, { reason, ...extra });

/** Integer minor units only: `"12345"`. `"123.5"`, `"1.00"`, exponents, separators, numbers and BigInts are refused, never rounded. */
export function parseMinorUnits(v: unknown): bigint {
  if (typeof v !== 'string' || !MINOR_UNITS_RE.test(v)) throw bad('amount_not_integer_minor_units', 'Amounts are integer minor units as strings (for example "12345")');
  const n = BigInt(v);
  if (n > INT64_MAX || n < -INT64_MAX) throw bad('amount_not_integer_minor_units', 'Amount is out of range');
  return n;
}

/** A UUID or nothing; anything else is refused before it can reach a uuid column. */
export function checkUuid(v: unknown, name: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw bad('ledger_uuid_invalid', `${name} must be a UUID`, { field: name });
  return v.toLowerCase();
}

/** 1 to 2000 characters, not blank (the column check would otherwise surface as an internal error). */
export function checkReason(v: unknown): string {
  if (typeof v !== 'string' || v.trim().length === 0) throw bad('ledger_reason_required', 'A reason is required');
  if (v.length > MAX_REASON_LENGTH) throw bad('ledger_reason_invalid', `reason is at most ${MAX_REASON_LENGTH} characters`);
  if (!textIsStorable(v)) throw bad('ledger_text_invalid', 'reason holds a NUL or an unpaired surrogate');
  return v;
}

/**
 * `source` must be a plain JSON object of at most 8 KB. `source.kind = 'refund'` is refused for every caller: a refund is the
 * entry kind `refund` (set only by an internal producer), and the word keeps that one meaning.
 */
export function checkSource(v: unknown): Record<string, unknown> {
  const raw = v ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw) || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) {
    throw bad('ledger_source_invalid', 'source must be a plain object');
  }
  // Serialize once and work on the parsed copy: what is checked, hashed and stored is exactly these bytes, so a
  // `toJSON` or getter cannot show one value to the checks and store another.
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    throw bad('ledger_source_invalid', 'source must be plain JSON (no BigInt or cycles)');
  }
  if (typeof json !== 'string' || Buffer.byteLength(json) > MAX_SOURCE_BYTES) {
    throw bad(typeof json === 'string' ? 'ledger_source_too_large' : 'ledger_source_invalid', `source must be a JSON object of at most ${MAX_SOURCE_BYTES} bytes`);
  }
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw bad('ledger_source_invalid', 'source must be a plain object');
  if (!jsonTextIsStorable(parsed)) throw bad('ledger_text_invalid', 'source holds a NUL or an unpaired surrogate');
  const source = parsed as Record<string, unknown>;
  if (source.kind === 'refund') throw bad('ledger_source_reserved', 'source.kind refund is reserved: a refund is the entry kind refund');
  return source;
}

/** Postgres text and jsonb refuse NUL, and a lone surrogate cannot be encoded as UTF-8: refuse both before the database does. */
const BAD_TEXT_RE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const textIsStorable = (s: string): boolean => !BAD_TEXT_RE.test(s);

function jsonTextIsStorable(v: unknown): boolean {
  if (typeof v === 'string') return textIsStorable(v);
  if (Array.isArray(v)) return v.every(jsonTextIsStorable);
  if (typeof v === 'object' && v !== null) return Object.entries(v).every(([k, x]) => textIsStorable(k) && jsonTextIsStorable(x));
  return true;
}

/** An idempotency key: 1 to 300 characters of storable text. */
export function checkIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || key.length < 1 || key.length > 300) throw bad('idempotency_key_invalid', 'idempotencyKey must be 1 to 300 characters');
  if (!textIsStorable(key)) throw bad('ledger_text_invalid', 'idempotencyKey holds a NUL or an unpaired surrogate');
  return key;
}

/** The pure half of a reversal: validates the request and computes its (key-order independent) hash. */
export function normalizeReverse(input: {
  entryId: string;
  idempotencyKey: string;
  reason: string;
  source?: Record<string, unknown>;
  approvedBy?: string;
  runId?: string;
  internal?: { manual?: boolean; opening?: boolean };
}): { entryId: string; reason: string; source: Record<string, unknown>; approvedBy: string | null; runId: string | null; requestHash: string } {
  const key = checkIdempotencyKey(input.idempotencyKey);
  const manual = checkManualKey(key, input.internal?.manual);
  if (key.startsWith('openrev:') !== (input.internal?.opening === true)) throw bad('ledger_key_reserved', 'The openrev: idempotency prefix is reserved for opening recomputes');
  const entryId = checkUuid(input.entryId, 'entryId');
  if (entryId === null) throw bad('ledger_uuid_invalid', 'entryId must be a UUID', { field: 'entryId' });
  const reason = checkReason(input.reason);
  const source = checkSource(input.source);
  const approvedBy = checkUuid(input.approvedBy, 'approvedBy');
  const runId = checkUuid(input.runId, 'runId');
  // runId joins the hash only when given, so the hashes of the reversals already stored do not change
  const requestHash = createHash('sha256').update(canonicalJson({ op: 'reverse', entryId, reason, source, approvedBy: manual ? null : approvedBy, ...(runId !== null ? { runId } : {}) })).digest('hex');
  return { entryId, reason, source, approvedBy, runId, requestHash };
}

function parseEffectiveAt(v: Date | string | undefined, historical = false): Date | null {
  if (v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) throw bad('effective_at_invalid', 'effectiveAt is not a valid time');
  // imported history happened in the past: from 1970 up to now (the database exempts it from the live range check)
  if (historical) {
    if (d.getTime() < HISTORICAL_MIN || d.getTime() > Date.now()) throw bad('effective_at_out_of_range', 'A historical entry must be dated between 1970-01-01 and now');
    return d;
  }
  // business time of a posted event: it has happened, give or take clock skew. Back-dating is not capped (late webhooks and
  // catch-up are legitimate); history import and openings are other entry kinds with their own rules.
  if (d.getTime() < EFFECTIVE_AT_MIN || d.getTime() > Date.now() + EFFECTIVE_AT_SKEW_MS) {
    throw bad('effective_at_out_of_range', 'effectiveAt must be between 2000-01-01 and five minutes from now');
  }
  return d;
}

/**
 * The pure half of a post: validates the shape, parses amounts to BigInt, checks every currency balances, reserves the
 * refund kind (and its key) for internal producers, and computes the idempotency `request_hash` (line order does not matter).
 */
export function normalizePost(input: LedgerPostInput, opts: { historical?: boolean } = {}): NormalizedPost {
  const historical = opts.historical === true;
  const key = checkIdempotencyKey(input.idempotencyKey);
  const manual = checkManualKey(key, input.internal?.manual);
  if (key.startsWith(HISTORY_KEY_PREFIX) !== historical) throw bad('ledger_key_reserved', historical ? 'A historical entry needs a hist: key' : 'The hist: idempotency prefix is reserved for the history import');
  if (historical && (input.effectiveAt === undefined || input.kind === 'transfer' || input.approvedBy !== undefined || input.runId !== undefined || manual || input.internal?.refund === true)) {
    throw bad('ledger_historical_shape', 'A historical entry is a plain posting with a required effectiveAt');
  }
  if (OPENING_KEY_RE.test(key)) throw bad('ledger_key_reserved', 'The open: and openrev: idempotency prefixes are reserved for openings');
  if (!Array.isArray(input.lines) || input.lines.length < 2) throw bad('ledger_entry_lines', 'An entry needs at least two lines');
  if (input.lines.length > MAX_LINES) throw bad('ledger_too_many_lines', `An entry has at most ${MAX_LINES} lines`);
  const internalRefund = input.internal?.refund === true;
  // the refund kind and the internal refund flag go together: neither alone, and no other kind with the flag
  const kind = input.kind ?? (internalRefund ? 'refund' : 'posting');
  if (kind !== 'posting' && kind !== 'transfer' && kind !== 'down_payment' && kind !== 'refund') throw bad('ledger_kind_invalid', 'kind must be posting, transfer, down_payment or refund');
  if ((kind === 'refund') !== internalRefund) throw bad('ledger_kind_invalid', 'the refund kind is only for internal producers');
  if (key.startsWith(REFUND_KEY_PREFIX) !== (kind === 'refund')) {
    throw bad('ledger_key_reserved', kind === 'refund' ? 'A refund needs a refund: idempotency key' : 'The refund: idempotency prefix is reserved for refunds');
  }
  if (key.startsWith(DOWN_PAYMENT_KEY_PREFIX) !== (kind === 'down_payment')) {
    throw bad('ledger_key_reserved', kind === 'down_payment' ? 'A down payment needs a dp: idempotency key' : 'The dp: idempotency prefix is reserved for down payments');
  }
  const lines: NormalizedLine[] = input.lines.map((l) => {
    const amount = parseMinorUnits(l.amountMinor);
    if (typeof l.account !== 'string' || l.account.length < 1 || l.account.length > 200 || !textIsStorable(l.account)) throw bad('ledger_key_invalid', 'Account keys are 1 to 200 characters of plain text');
    if (typeof l.bucket !== 'string' || !BUCKET_KEY_RE.test(l.bucket)) throw bad('ledger_key_invalid', 'Bucket keys are lowercase letters, digits and underscores');
    const currency = l.currency ?? 'INR';
    if (!CURRENCY_RE.test(currency)) throw bad('ledger_currency_invalid', 'currency must be a three-letter upper-case code');
    return { account: l.account, bucket: l.bucket, amount, currency };
  });
  if (lines.some((l) => l.amount === 0n)) throw bad('ledger_zero_line', 'A line may not be zero');
  if (kind === 'down_payment') {
    // money coming in only: it lands in the down_payment bucket (customer side positive, the clearing side is a system account)
    if (lines.some((l) => l.bucket !== DOWN_PAYMENT_BUCKET)) throw bad('ledger_down_payment_shape', `A down payment touches only the ${DOWN_PAYMENT_BUCKET} bucket`);
    const customer = lines.filter((l) => !l.account.startsWith('@'));
    if (customer.length === 0 || customer.some((l) => l.amount < 0n)) throw bad('ledger_down_payment_shape', 'A down payment credits ordinary accounts with a positive amount; taking it back is a reversal');
  }
  const sums = new Map<string, bigint>();
  for (const l of lines) sums.set(l.currency, (sums.get(l.currency) ?? 0n) + l.amount);
  const off = [...sums].filter(([, s]) => s !== 0n).map(([c]) => c);
  if (off.length > 0) throw bad('ledger_unbalanced', 'The lines do not sum to zero in every currency', { currencies: off });
  const source = checkSource(input.source);
  const approvedBy = checkUuid(input.approvedBy, 'approvedBy');
  const runId = checkUuid(input.runId, 'runId');
  const effectiveAt = parseEffectiveAt(input.effectiveAt, historical);
  const reason = input.reason === undefined ? null : checkReason(input.reason);
  const sorted = [...lines]
    .map((l) => ({ a: l.account, b: l.bucket, c: l.currency, m: l.amount.toString() }))
    .sort((x, y) => { const p = x.a + '\0' + x.b + '\0' + x.c + '\0' + x.m; const q = y.a + '\0' + y.b + '\0' + y.c + '\0' + y.m; return p < q ? -1 : p > q ? 1 : 0; });
  const requestHash = createHash('sha256')
    .update(
      canonicalJson({ kind, lines: sorted, reason, source, effectiveAt: effectiveAt?.toISOString() ?? null, approvedBy: manual ? null : approvedBy, runId, ...(historical ? { historical: true } : {}) }),
    )
    .digest('hex');
  return { kind, idempotencyKey: key, lines, effectiveAt, reason, source, approvedBy, runId, historical, requestHash };
}
