// MIG1-T6: the `code_sequence` column type, `AAAA0001` ... `AAAA9999`, then `AAAB0001`. The digits restart at 0001 and the
// letters step from the right (Z carries to A). The index of a code is `lettersAsBase26 * 9999 + digits`, digits 1 to 9999,
// so codes sort the same way as their indexes. Pure: it also runs in the browser; the database copy is private.code_seq_index.

/** The patterns a column may use. */
export const CODE_SEQUENCE_PATTERNS = ['AAAA0000'] as const;
export type CodeSequencePattern = (typeof CODE_SEQUENCE_PATTERNS)[number];

const LETTERS = 4;
const DIGITS_PER_BLOCK = 9999;
const LETTER_BLOCKS = 26 ** LETTERS;
/** The highest index, `ZZZZ9999`. */
const CODE_SEQUENCE_MAX_INDEX = LETTER_BLOCKS * DIGITS_PER_BLOCK;

const CODE_RE = /^([A-Z]{4})([0-9]{4})$/;

/** True when `v` is a well-formed code (four capital letters, four digits that are not 0000). */
export function isCode(v: unknown): v is string {
  const m = typeof v === 'string' ? CODE_RE.exec(v) : null;
  return m !== null && m[2] !== '0000';
}

/** The index of a code (`AAAA0001` is 1); throws `RangeError` for anything that is not a code. */
export function codeToIndex(code: string): number {
  const m = typeof code === 'string' ? CODE_RE.exec(code) : null;
  if (!m || m[2] === '0000') throw new RangeError('not a code');
  let letters = 0;
  for (const ch of m[1]!) letters = letters * 26 + (ch.charCodeAt(0) - 65);
  return letters * DIGITS_PER_BLOCK + Number(m[2]);
}

/** The code of an index from 1 to `ZZZZ9999`'s; throws `RangeError` outside that range. */
export function indexToCode(index: number): string {
  if (!Number.isInteger(index) || index < 1 || index > CODE_SEQUENCE_MAX_INDEX) throw new RangeError('code index out of range');
  const zero = index - 1;
  let letters = Math.floor(zero / DIGITS_PER_BLOCK);
  const digits = (zero % DIGITS_PER_BLOCK) + 1;
  let out = '';
  for (let i = 0; i < LETTERS; i++) {
    out = String.fromCharCode(65 + (letters % 26)) + out;
    letters = Math.floor(letters / 26);
  }
  return out + String(digits).padStart(4, '0');
}
