// Masking and scanning for the workflow export document (SP-T4). `mask-secret-keys.ts` masks by key NAME; a portable
// file also needs URLs (userinfo, query values, token-like path segments), name/value header lists and a few more key
// names. A masked value contains MASK; `maskedIn` finds them again (import response, validate, emitter off-switch).

import { isSecretKey, MASK } from './mask-secret-keys';

const MAX_DEPTH = 16;
const SCAN_DEPTH = 64; // scans must outreach maskDeep, whatever wrapper they start from
/** Normalised key names that hold secrets in a free-form bag (config, inputs, values) but are too common to mask in a structure. */
const BAG_KEY = /^(key|sas|sig|dsn)$|accesskey|authkey|connectionstring|databaseurl|connectionurl/;
const HEADER_SECRET = /auth|key|token|secret|signature|cookie|credential|password/i;
/** A path slug that looks like a credential: long, no separators beyond token characters, and holding a digit or no hyphen (hyphenated slugs like `getting-started-with-your-account` stay). */
const TOKEN_SEGMENT = /^(?=.*\d|[^-]*$)[A-Za-z0-9_\-.~%:]{20,}$/;
const TOKEN_VALUE = /^(?=.*\d)[A-Za-z0-9_\-.~%+/=:]{20,}$/;
/** Short words that collide with ordinary ones (`keyword`, `monkey`, `postcode`): matched as whole words only. */
const SHORT_WORDS = new Set(['key', 'keys', 'sig', 'code', 'pass', 'sas', 'auth', 'jwt', 'sid']);
/** Long words that are secrets wherever they sit in a name (`accesstoken`, `clientsecret`, `userpassword`, `jsessionid`). */
const LONG_SECRET = /token|secret|passw|passphrase|pwd|credential|session|signature|apikey|accesskey|authorization|authcode|passcode/;
/** A query / fragment key is secret by its words (`api_key`, `accessToken`, `X-Auth`) or a long secret word inside them; `keyword` and `postcode` stay. */
const secretParam = (k: string): boolean => {
  const decoded = (() => { try { return decodeURIComponent(k); } catch { return k; } })();
  const spaced = decoded.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.split(/[^a-z0-9]+/).some((w) => SHORT_WORDS.has(w) || LONG_SECRET.test(w));
};
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
/** Only a credential-shaped word after the scheme (8+ token characters with a digit), so `Basic salary` stays. */
const AUTH_TEXT = /\b(Bearer|Basic|Token)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/gi;
const norm = (k: string): string => k.toLowerCase().replace(/[^a-z0-9]/g, '');

/** `https://u:p@host/services/T0/B0/XXXXXXXXXXXXXXXXXXXXXXXX?token=abc#frag` → userinfo, token-like path segments, query values and fragment replaced.
 *  Any scheme, anywhere in a text; `{{templates}}` are kept as they are. */
export function maskUrl(s: string): string {
  const keep: string[] = [];
  const hold = (x: string): string => x.replace(/\{\{[^}]*\}\}/g, (t) => `\u0000${keep.push(t) - 1}\u0000`);
  const back = (x: string): string => x.replace(/\u0000(\d+)\u0000/g, (_, i: string) => keep[Number(i)]!);
  const masked = hold(s)
    .replace(AUTH_TEXT, (_, scheme: string) => `${scheme} ${MASK}`)
    .replace(URL_IN_TEXT, (u) => {
      const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(u);
      if (!m) return u;
      const [, scheme, authority, path = '', query, hash] = m;
      const at = authority!.lastIndexOf('@');
      const host = at >= 0 ? `${MASK}@${authority!.slice(at + 1)}` : authority!;
      const p = path.split('/').map((seg) => (TOKEN_SEGMENT.test(seg) ? MASK : seg)).join('/');
      const params = (list: string): string =>
        list.split('&').map((kv) => {
          const i = kv.indexOf('=');
          const val = kv.slice(i + 1);
          return i < 0 || /^\u0000\d+\u0000$/.test(val) || !(secretParam(kv.slice(0, i)) || TOKEN_VALUE.test(val)) ? kv : `${kv.slice(0, i)}=${MASK}`;
        }).join('&');
      const q = query ? `?${params(query.slice(1))}` : '';
      // a fragment is a plain anchor unless it is `key=value` pairs (OAuth implicit grants) or itself token-shaped
      const frag = hash ? (hash.includes('=') ? `#${params(hash.slice(1))}` : TOKEN_VALUE.test(hash.slice(1)) ? `#${MASK}` : hash) : '';
      return `${scheme}${host}${p}${q}${frag}`;
    });
  return back(masked);
}

const nameOf = (x: unknown): string | null => {
  const o = x as { name?: unknown; key?: unknown };
  return typeof o.name === 'string' ? o.name : typeof o.key === 'string' ? o.key : null;
};
const isHeaderList = (v: unknown[]): v is { value: unknown }[] =>
  v.length > 0 && v.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x) && nameOf(x) !== null && 'value' in (x as object));
const secretHeader = (n: string): boolean => HEADER_SECRET.test(n) || isSecretKey(n);

/** `bag`: a free-form key/value bag, where the extra BAG_KEY names are secrets too. */
export function maskDeep<T>(value: T, bag: boolean, depth = 0, headers = false): T {
  if (typeof value === 'string') return maskUrl(value) as unknown as T;
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return MASK as unknown as T;
  if (Array.isArray(value)) {
    if (isHeaderList(value)) {
      return value.map((h) => ({ ...h, value: secretHeader(nameOf(h)!) ? MASK : maskDeep(h.value, bag, depth + 1) })) as unknown as T;
    }
    return value.map((x) => maskDeep(x, bag, depth + 1)) as unknown as T;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      isSecretKey(k) || (bag && BAG_KEY.test(norm(k))) || (headers && secretHeader(k))
        ? MASK
        : maskDeep(v, bag, depth + 1, norm(k) === 'headers'),
    ]),
  ) as T;
}

/** Dotted paths of every string that contains MASK (a masked value or a partly masked URL). */
export function maskedIn(value: unknown, prefix = '', depth = 0): string[] {
  if (typeof value === 'string') return value.includes(MASK) ? [prefix] : [];
  if (value === null || typeof value !== 'object' || depth >= SCAN_DEPTH) return [];
  const entries: [string, unknown][] = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value as Record<string, unknown>);
  return entries.flatMap(([k, v]) => maskedIn(v, prefix === '' ? k : `${prefix}.${k}`, depth + 1));
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** Dotted paths of strings holding a UUID: an id of the source workspace that cannot be resolved here. */
export function uuidsIn(value: unknown, prefix = '', depth = 0): string[] {
  if (typeof value === 'string') return UUID.test(value) ? [prefix] : [];
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return [];
  const entries: [string, unknown][] = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value as Record<string, unknown>);
  return entries.flatMap(([k, v]) => uuidsIn(v, prefix === '' ? k : `${prefix}.${k}`, depth + 1));
}
