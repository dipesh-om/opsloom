import type { MaskSpec } from './access.ts';

// SP-CB-01: the `sensitive` column kind. The data cell never holds the value: it holds `<token>` or `<token>.<tail>`, where
// the token names the sealed value in the vault and the tail is the clear part of the mask (the last n characters, n <= 4,
// design 2026-10-19 Q3). Pure: no I/O, ships to the browser.

/** The largest value a sensitive column holds, in bytes (the server enforces the same cap when it seals). */
export const MAX_SENSITIVE_BYTES = 4096;
export const MASK_PLACEHOLDER = '•';
const MASK_WIDTH = 10;

export const SENSITIVE_VALIDATORS = ['none', 'aadhaar'] as const;
export type SensitiveValidator = (typeof SENSITIVE_VALIDATORS)[number];

// ---- Verhoeff ------------------------------------------------------------------------------------------------------------

const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1], [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
] as const;
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1], [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
] as const;
const INV = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9] as const;

/** Does the digit string (check digit last) satisfy the Verhoeff checksum? */
export function verhoeffValid(digits: string): boolean {
  if (!/^[0-9]+$/.test(digits)) return false;
  let c = 0;
  const rev = [...digits].reverse();
  for (let i = 0; i < rev.length; i++) c = D[c]![P[i % 8]![Number(rev[i])]!]!;
  return c === 0;
}

/** The check digit to append to `base` so the whole string is Verhoeff-valid (used to build fictional test numbers). */
export function verhoeffCheckDigit(base: string): string {
  if (!/^[0-9]+$/.test(base)) throw new Error('verhoeff: digits only');
  let c = 0;
  const rev = [...base].reverse();
  for (let i = 0; i < rev.length; i++) c = D[c]![P[(i + 1) % 8]![Number(rev[i])]!]!;
  return String(INV[c]);
}

// ---- Validators ----------------------------------------------------------------------------------------------------------

export type SensitiveResult = { ok: true; value: string } | { ok: false; message: string };

/** Checks a plain value before it is sealed. The messages never echo the value. */
export function validateSensitive(validator: SensitiveValidator, value: unknown): SensitiveResult {
  if (typeof value !== 'string') return { ok: false, message: validator === 'aadhaar' ? 'Invalid ID number' : 'Expected text' };
  if (validator === 'aadhaar') {
    const digits = value.replace(/[\s-]/g, '');
    // a real number never starts with 0 or 1; 12 digits; Verhoeff checksum
    return /^[2-9][0-9]{11}$/.test(digits) && verhoeffValid(digits) ? { ok: true, value: digits } : { ok: false, message: 'Invalid ID number' };
  }
  const v = value.trim();
  if (v === '') return { ok: false, message: 'Expected text' };
  if (new TextEncoder().encode(v).length > MAX_SENSITIVE_BYTES) return { ok: false, message: 'Too long' };
  return { ok: true, value: v };
}

// ---- The stored cell and its mask ----------------------------------------------------------------------------------------

const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CELL_RE = /^([0-9a-f-]{36})(?:\.(.{1,4}))?$/u;

/** The clear part of the mask: the last n characters of a `last` format when the value is at least 2n long, else nothing. */
export function sensitiveTail(spec: MaskSpec, value: string): string {
  if (spec.kind !== 'last') return '';
  const chars = Array.from(value);
  return chars.length < 2 * spec.n ? '' : chars.slice(-spec.n).join('');
}

export const sensitiveCell = (token: string, tail: string): string => (tail === '' ? token : `${token}.${tail}`);

export function parseSensitiveCell(cell: unknown): { token: string; tail: string } | null {
  if (typeof cell !== 'string') return null;
  const m = CELL_RE.exec(cell);
  if (!m || !TOKEN_RE.test(m[1]!)) return null;
  return { token: m[1]!, tail: m[2] ?? '' };
}

/**
 * The mask a reader sees for a stored cell: the fixed width of CE-A3, the tail when the format is `last` (and the cell has
 * one), else all placeholders. Null for an empty cell. A malformed cell or a format this kind does not support is a full mask.
 */
export function renderSensitiveMask(spec: MaskSpec, cell: unknown): string | null {
  if (cell === null || cell === undefined || cell === '') return null;
  const parsed = parseSensitiveCell(cell);
  const tail = parsed && spec.kind === 'last' ? Array.from(parsed.tail).slice(-Math.min(spec.n, 4)).join('') : '';
  return MASK_PLACEHOLDER.repeat(MASK_WIDTH - Array.from(tail).length) + tail;
}
