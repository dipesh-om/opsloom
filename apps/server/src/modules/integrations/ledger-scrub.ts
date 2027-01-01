import { secretNeedles } from '../../common/http/scrub';

const MASK = '•••';
// Anything nested deeper than this is replaced by TOO_DEEP everywhere, result.output included (ok stays true).
const MAX_DEPTH = 64;
const TOO_DEEP = '[too deep]';
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Integration-local scrubbing on top of N's `secretNeedles`: adds lowercase-hex percent-encoding, `encodeURI`, the
 * JSON-escaped and `\/`-escaped forms, matches every needle that holds a `%` case-insensitively (an upstream may echo
 * `%2f` or `%2F`), and masks an api_key_query parameter by name wherever it appears as `param=value` text (the value
 * may use any encoding). Always depth-limits (64) so a hostile deeply nested body can't overflow the stack.
 */
export function makeScrubber(secret: string | null, opts: { basicUsername?: string; queryParam?: string }): <T>(value: T) => T {
  const needles = new Set(secretNeedles(secret, { basicUsername: opts.basicUsername }));
  if (secret && secret.length >= 4) {
    const lowerHex = (s: string) => s.replace(/%[0-9A-Fa-f]{2}/g, (m) => m.toLowerCase());
    for (const n of [...needles]) if (n.includes('%')) needles.add(lowerHex(n));
    needles.add(encodeURI(secret));
    needles.add(lowerHex(encodeURI(secret)));
    const json = JSON.stringify(secret).slice(1, -1);
    needles.add(json);
    needles.add(json.replace(/\//g, '\\/'));
    needles.add(secret.replace(/\//g, '\\/'));
  }
  const list = [...needles].filter((n) => n.length >= 4).sort((a, b) => b.length - a.length);
  const res = list.map((n) => (n.includes('%') ? new RegExp(escapeRe(n), 'gi') : null));
  const param = opts.queryParam ? new RegExp(`(^|[?&;\\s"'(])(${escapeRe(opts.queryParam)}=)[^&#\\s"'<>]*`, 'gi') : null;
  const fix = (s: string): string => {
    let out = s;
    list.forEach((n, i) => {
      const re = res[i];
      out = re ? out.replace(re, MASK) : out.split(n).join(MASK);
    });
    return param ? out.replace(param, `$1$2${MASK}`) : out;
  };
  const walk = (v: unknown, depth = 0): unknown => {
    if (typeof v === 'string') return fix(v);
    if (v === null || typeof v !== 'object') return v;
    if (depth >= MAX_DEPTH) return TOO_DEEP;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [fix(k), walk(x, depth + 1)]));
  };
  return (v) => walk(v) as typeof v;
}

const BAD_CHARS = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Postgres text/jsonb refuse NUL and lone surrogates: drop NUL, replace lone surrogates with U+FFFD (strings and keys, recursively). */
export function sanitizeForLedger<T>(value: T): T {
  const fix = (s: string) => s.replace(BAD_CHARS, (m) => (m === '\u0000' ? '' : '�'));
  const walk = (v: unknown, depth = 0): unknown => {
    if (typeof v === 'string') return fix(v);
    if (v === null || typeof v !== 'object') return v;
    if (depth >= MAX_DEPTH) return TOO_DEEP;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [fix(k), walk(x, depth + 1)]));
  };
  return walk(value) as T;
}
