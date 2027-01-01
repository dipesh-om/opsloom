import { PlatformError } from '../../../common/errors';

// Track H Task 3: exact paise <-> rupee-string conversion. Integer/string math only: a Number never holds a decimal.

const RUPEES_RE = /^(\d+)(?:\.(\d{1,2}))?$/;

const bad = (message: string): PlatformError => new PlatformError('type_mismatch', message, { boundary: 'payments.amount' });

/** "123.45" -> 12345. At most 2 decimals; no sign, exponent, whitespace or empty parts; the amount must be positive and safe. */
export function rupeesToMinor(s: string): number {
  const m = typeof s === 'string' ? RUPEES_RE.exec(s) : null;
  if (!m) throw bad('amount must be a positive decimal with at most 2 decimals');
  const minor = BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
  if (minor <= 0n) throw bad('amount must be positive');
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw bad('amount is too large');
  return Number(minor);
}

/** 12345 -> "123.45", 5 -> "0.05", 100 -> "1.00" (always two decimals). */
export function minorToRupees(n: number): string {
  if (!Number.isSafeInteger(n) || n <= 0) throw bad('amount must be a positive integer number of paise');
  const b = BigInt(n);
  return `${b / 100n}.${(b % 100n).toString().padStart(2, '0')}`;
}

/** Non-throwing form for provider payloads: a JSON number or a decimal string of rupees to paise; null for anything `rupeesToMinor` rejects. */
export function parseRupeesMinor(v: unknown): number | null {
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : v;
  try {
    return rupeesToMinor(s as string);
  } catch {
    return null;
  }
}
