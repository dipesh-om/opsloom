// Pure core of scripts/no-customer-names.test.mjs: the guard patterns, the allow-list parser and the scanner.

import { termRe } from './forbidden-terms.mjs';

/** The record keys always count; the customer name counts when `terms` (scripts/forbidden-terms.txt) is given. */
export const patternsFor = (terms) => {
  const re = termRe(terms);
  return [...(re ? [{ name: 'name', re }] : []), { name: 'record-keys', re: /\b(VEH|HUB)-\d{2,}|\bDP-0\d/ }];
};

/** Allow-list entries under these prefixes must be gone once Task 24 turns the strict check on. */
export const STRICT_PREFIXES = ['scripts/', 'apps/'];

/** the internal docs folder is where the name may live; the guard's own three files spell the patterns. */
const SKIPPED = /^(docs\/internal\/|scripts\/(lib\/(customer-names|no-infra-names)\.mjs|customer-names\.allow|forbidden-terms\.txt|no-customer-names\.test\.mjs)$)/;

/** `<glob>  # <part N>: <reason>` per line; blank lines and lines starting with `#` are ignored. A line without a reason throws. */
export function parseAllow(text) {
  const out = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('#');
    const glob = (at < 0 ? line : line.slice(0, at)).trim();
    const reason = at < 0 ? '' : line.slice(at + 1).trim();
    if (!glob || !reason) throw new Error(`customer-names.allow line ${i + 1}: "${line}" needs a reason after "#" (the task or part that removes it)`);
    out.push({ glob, reason });
  }
  return out;
}

/** `**` crosses directories, `*` does not. */
export function globToRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; } else re += '[^/]*';
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const isBinary = (bytes) => bytes.subarray(0, 8000).includes(0);
const lower = (b) => Buffer.from(b.map((x) => (x >= 65 && x <= 90 ? x + 32 : x)));

function hitsOf(f, terms, noSkip = false) {
  if (!noSkip && SKIPPED.test(f.path)) return [];
  const patterns = patternsFor(terms);
  const out = [];
  for (const p of patterns) if (p.re.test(f.path)) out.push({ path: f.path, line: null, pattern: p.name });
  if (isBinary(f.bytes)) {
    const bytes = lower(f.bytes);
    if ((terms ?? []).some((t) => bytes.includes(Buffer.from(t.toLowerCase())))) out.push({ path: f.path, line: null, pattern: 'name' });
    return out;
  }
  const lines = f.bytes.toString('utf8').split('\n');
  for (const [i, text] of lines.entries()) for (const p of patterns) if (p.re.test(text)) out.push({ path: f.path, line: i + 1, pattern: p.name });
  return out;
}

/** Every hit not covered by the allow-list, in file then line order. */
export function scan(files, allow, terms = null, noSkip = false) {
  const res = allow.map((a) => globToRe(a.glob));
  return files.flatMap((f) => (res.some((r) => r.test(f.path)) ? [] : hitsOf(f, terms, noSkip)));
}

/** Allow-list globs that match no file with a hit. */
export function staleAllow(allow, files, terms = null) {
  const hitPaths = files.filter((f) => hitsOf(f, terms).length > 0).map((f) => f.path);
  return allow.filter((a) => !hitPaths.some((p) => globToRe(a.glob).test(p))).map((a) => a.glob);
}
