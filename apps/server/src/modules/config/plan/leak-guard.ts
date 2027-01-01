/**
 * Leak guard for plan reports (defence in depth: reports carry counts and record keys only, never field values, so a check that
 * puts a value in a message is a bug; this module makes sure the value still does not reach the report).
 *
 * Every pattern here is bounded (explicit `{m,n}` limits, or a single linear scan), so a hostile string cannot cost more than linear time.
 * It mirrors the false-positive lessons of the workflow-export scanner: ISO dates and times, `INV-2026-10-0001` style references and epoch
 * numbers are not phone numbers; identifiers (`column:car.hub`, `tables/car_drop/table.yaml`) are not secrets.
 *
 * NOT DETECTED (a leak guard of shapes, not of meaning): personal names and any free-text prose; obfuscated emails (`john at example dot com`);
 * digits spelled out in words; non-ASCII digits other than Arabic-Indic, extended Arabic-Indic and fullwidth (normalised below); `@` look-alikes other
 * than fullwidth `＠` and small `﹫`; secrets that are short or word-like; phone numbers under 10 digits. The real defence is that reports carry counts
 * and record keys only; seeded-value tests (`findLeaks`) are what proves a given output is clean.
 */

/** What a redacted span becomes. Never the value, never a hash of it. */
export const REDACTED = '[redacted]';
/** Longest free-text cell and longest record key, after redaction. */
export const MAX_CELL = 500;
export const MAX_KEY = 100;

const URL_IN = /\b[a-z][a-z0-9+.-]{1,20}:\/\/\S{1,300}/gi;
const EMAIL_IN = /[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{1,63}/g;
const AUTH_IN = /\b(?:Bearer|Basic)\s{1,5}[A-Za-z0-9._~+/=-]{8,}/gi;
const PREFIXED_IN = /\b(?:(?:sk|pk|rk)[_-][A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9_]{8,}|gh[pous]_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})/g;
const UUID_IN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** `password=x`, `api_key: x`, `auth="x y"`: the VALUE is redacted, the name stays. `:` only after names that are unambiguous (not `key:`, `auth:`, `token:`). */
const KEYVAL_IN = /((?<![A-Za-z])(?:password|passwd|pwd|token|secret|api[_-]?key|auth|key)\s{0,3})([=:])\s{0,3}(?:"[^"]{1,200}"|'[^']{1,200}'|[^\s,;&"']{1,200})/gi;
const KEYVAL_COLON_OK = /^(?:password|passwd|pwd|secret|api[_-]?key)\s*$/i;
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const MONTH = '(?:0?[1-9]|1[0-2])';
const TIME = '(?:[T ]\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?';
/**
 * Real calendar-shaped dates (month 01-12, day 01-31, year 19xx/20xx), with an optional time, blanked before the phone scan so `2026-10-16 10:00:00`
 * and `16-10-2026 10:30` are not phones. Anything else (`9876-54-3210`, `98/76/5432 10`) is not a date and stays visible to the phone scan.
 */
const DATE_LIKE = new RegExp(`(?<!\\d)(?:(?:19|20)\\d{2}-${MONTH}-${DAY}|${DAY}[-/.]${MONTH}[-/.](?:19|20)\\d{2})${TIME}(?!\\d)`, 'g');
/** Document references of the form `INV-2026-10-0001` (2-6 letters, then dash-separated short digit groups). Glued prefixes like `mob-9000000008` are not references. */
const REF_LIKE = /(?<![A-Za-z0-9])[A-Za-z]{2,6}-\d{4}(?:-\d{1,6}){1,4}(?![\d-])/g;
/** A run of digits with phone separators; extended to the whole alphanumeric word around it, so a tail like `345678` or `abcdef` never survives. */
const PHONE_IN = /\+?\d[\d\s()./-]*\d/g;
const WORD = /[A-Za-z0-9_]/;
const EPOCH = /^1(?:\d{9}|\d{12})$/;
/** A long run of token characters; whether it is a secret is decided by `looksSecret`. */
const TOKEN_IN = /[A-Za-z0-9+/_=-]{24,}/g;
const NON_ASCII_DIGIT = /[٠-٩۰-۹０-９]/g;
const AT_LOOKALIKE = /[＠﹫]/g;

/** Arabic-Indic, extended Arabic-Indic and fullwidth digits become ASCII, fullwidth/small `@` becomes `@`, so the patterns below see them. */
const normalise = (s: string): string => s.replace(NON_ASCII_DIGIT, (d) => String.fromCharCode(48 + (d.charCodeAt(0) & 0xf))).replace(AT_LOOKALIKE, '@');

/** Shannon entropy in bits per character (same formula as the config-format secrets scan; kept local so this module has no workspace dependency). */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

const blank = (m: string): string => '\u0000'.repeat(m.length);

function redactPhones(s: string): string {
  const masked = s.replace(DATE_LIKE, blank).replace(REF_LIKE, blank);
  let out = '';
  let last = 0;
  for (const m of masked.matchAll(PHONE_IN)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length < 10 || (digits === m[0] && EPOCH.test(m[0]))) continue;
    let start = m.index;
    let end = m.index + m[0].length;
    while (start > last && WORD.test(masked[start - 1]!)) start--;
    while (end < masked.length && WORD.test(masked[end]!)) end++;
    out += s.slice(last, start) + REDACTED;
    last = end;
  }
  return out + s.slice(last);
}

/**
 * True when most of the token is made of dictionary-shaped pieces (`Car`, `Drop`, `access`), i.e. a name written in camelCase, Pascal_Snake or kebab-case.
 * A random token breaks into one and two character pieces, so almost none of its characters sit in a piece of three or more letters.
 */
function looksLikeName(t: string): boolean {
  const pieces = t.match(/[A-Z][a-z]+|[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? [];
  let total = 0;
  let wordy = 0;
  for (const p of pieces) {
    total += p.length;
    if (p.length >= 3 && /^[A-Za-z]+$/.test(p) && !/^[A-Z]+$/.test(p)) wordy += p.length;
  }
  return total > 0 && wordy / total >= 0.75;
}

/** Hex of 24+ characters, a lowercase-and-digit run of 32+, or a mixed-case-and-digit run with high entropy that is not a name. Snake_case and path-like names never qualify. */
function looksSecret(t: string): boolean {
  if (t.length >= 24 && /^[0-9a-fA-F]+$/.test(t)) return true;
  if (t.length >= 32 && /^[a-z0-9]+$/.test(t) && /\d/.test(t) && /[a-z]/.test(t)) return !looksLikeName(t);
  return /[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t) && entropy(t) >= 3.5 && !looksLikeName(t);
}

/** Replaces email, phone, uuid and secret shaped spans with a fixed marker, then caps the length. Never echoes a redacted value. */
export function redactReportText(s: string, max: number = MAX_CELL): string {
  let t = normalise(s).replace(URL_IN, REDACTED);
  if (t.includes('@')) t = t.replace(EMAIL_IN, REDACTED);
  t = t.replace(AUTH_IN, REDACTED).replace(PREFIXED_IN, REDACTED).replace(UUID_IN, REDACTED);
  t = t.replace(KEYVAL_IN, (m, name: string, sep: string) => (sep === ':' && !KEYVAL_COLON_OK.test(name) ? m : `${name}${sep}${REDACTED}`));
  t = redactPhones(t);
  t = t.replace(TOKEN_IN, (m) => (looksSecret(m) ? REDACTED : m));
  if (t.length <= max) return t;
  const cps = Array.from(t);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : t;
}

const PHONE_SEPARATORS = /[\s+().-]/g;
const PHONE_LIKE_SEED = /^\+?[\d\s().-]+$/;

/**
 * The labels (`seed#<index>`, never the value) of the seeds found in `text`, case-insensitively. Empty seeds are ignored (they would match everything).
 * A phone-like seed (digits and `+ - ( ) .` and spaces, 7+ digits) also matches with those separators stripped from both sides, so `+91 90000-00008`
 * is found in `919000000008`.
 */
export function findLeaks(text: string, seeds: readonly string[]): string[] {
  const hay = text.toLowerCase();
  let hayDigits: string | undefined;
  const found: string[] = [];
  seeds.forEach((seed, i) => {
    if (seed === '') return;
    if (hay.includes(seed.toLowerCase())) return void found.push(`seed#${i}`);
    if (PHONE_LIKE_SEED.test(seed)) {
      const bare = seed.replace(PHONE_SEPARATORS, '');
      if (bare.length < 7) return;
      hayDigits ??= hay.replace(PHONE_SEPARATORS, '');
      if (hayDigits.includes(bare)) found.push(`seed#${i}`);
    }
  });
  return found;
}

/** Throws when any output contains a seed. The message names the output label and the seed index only. */
export function assertNoLeaks(texts: Record<string, string>, seeds: readonly string[]): void {
  const hits = Object.entries(texts).flatMap(([label, text]) => findLeaks(text, seeds).map((seed) => `${label} contains ${seed}`));
  if (hits.length > 0) throw new Error(`leak guard: ${hits.join('; ')}`);
}
