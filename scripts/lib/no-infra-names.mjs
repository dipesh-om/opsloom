// Pure core of scripts/no-infra-names.test.mjs (PUB Task 5): infrastructure names, the old domain and real-looking phone
// numbers stay out of the repo. Allow-list format and glob rules are the same as scripts/customer-names.allow.
import { globToRe } from './customer-names.mjs';

export { parseAllow } from './customer-names.mjs';

import { escapeRe } from './forbidden-terms.mjs';

// Patterns that name no customer word, then the ones built from the terms of scripts/forbidden-terms.txt (none without the file).
const COMMON = [
  // a bucket named by the environment (`gs://${bucket}` / `gs://<bucket>`) holds no name; only a literal bucket is a hit
  { name: 'gcs-bucket', re: /gs:\/\/(?!example-|\$\{|<)/ },
  // spelled in two halves so this file, which the export scans too, does not name the region
  { name: 'region', re: new RegExp('asia-' + 'south1') },
];

export const patternsFor = (terms) => {
  const t = (terms ?? []).map(escapeRe).join('|');
  if (!t) return COMMON;
  return [
    { name: 'project-name', re: new RegExp(`(?:${t})-co-(dev|prod|uat)`, 'i') },
    ...COMMON,
    { name: 'mail-domain', re: new RegExp(`@(?:${t})\\.`, 'i') },
    { name: 'old-domain', re: new RegExp(`(?:${t})\\.co\\.in`, 'i') },
  ];
};

/** the one synthetic phone set (PUB-D5): +91900000 plus four digits. */
export const SYNTHETIC_PHONE = /^\+91900000\d{4}$/;
const PHONE = /\+91[ ()-]*\d(?:[ ()-]*\d){9}/g;
const digitsOnly = (s) => s.replace(/[ ()-]/g, '');

/** the internal docs folder is skipped; the guard's own files spell the patterns. */
const SKIPPED = /^(docs\/internal\/|scripts\/(lib\/)?no-infra-names\.(mjs|allow|test\.mjs)$)/;
const isBinary = (bytes) => bytes.subarray(0, 8000).includes(0);

function hitsOf(f, terms, noSkip = false) {
  const patterns = patternsFor(terms);
  if ((!noSkip && SKIPPED.test(f.path)) || isBinary(f.bytes)) return [];
  const out = [];
  for (const [i, text] of f.bytes.toString('utf8').split('\n').entries()) {
    for (const p of patterns) if (p.re.test(text)) out.push({ path: f.path, line: i + 1, pattern: p.name });
    for (const m of text.matchAll(PHONE)) {
      if (!SYNTHETIC_PHONE.test(digitsOnly(m[0]))) { out.push({ path: f.path, line: i + 1, pattern: 'phone' }); break; }
    }
  }
  return out;
}

export function scan(files, allow, terms = null, noSkip = false) {
  const res = allow.map((a) => globToRe(a.glob));
  return files.flatMap((f) => (res.some((r) => r.test(f.path)) ? [] : hitsOf(f, terms, noSkip)));
}

export function staleAllow(allow, files, terms = null) {
  const hitPaths = files.filter((f) => hitsOf(f, terms).length > 0).map((f) => f.path);
  return allow.filter((a) => !hitPaths.some((p) => globToRe(a.glob).test(p))).map((a) => a.glob);
}
