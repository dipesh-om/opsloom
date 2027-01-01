// WB-DS lint (packages/ui/DESIGN.md §1, §4, §5), WARN mode: always exits 0. Counts class-name violations per rule
// and compares them with packages/ui/ui-lint-baseline.json; a rule above its baseline prints a warning.
// `node scripts/ui-lint.mjs --update` rewrites the baseline (do that in a PR that removes violations, never to hide new ones).
// Limits: one line at a time, so a `<select` or `title=` alone on its own line is missed; title= is counted on DOM tags, Button, IconButton and Link only (other components use title as a prop).
// Phase 4 flips this to an error. Rules already enforced as errors live in scripts/design-scale.test.mjs.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASELINE = join(ROOT, 'packages/ui/ui-lint-baseline.json');
const SKIP = new Set(['node_modules', '.next', 'dist', '.turbo', 'stories']);
const PALETTE = '(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)';
const T = '(?<![\\w-])';

export const RULES = {
  'arbitrary-text-size': new RegExp(`${T}text-\\[\\d`),
  'arbitrary-width': new RegExp(`${T}(?:min-|max-)?w-\\[(?!calc\\(|var\\()`),
  'arbitrary-z-index': new RegExp(`${T}z-\\[`),
  'arbitrary-shadow': new RegExp(`${T}shadow-\\[`),
  'palette-colour': new RegExp(`${T}(?:bg|text|border|ring|fill|stroke|from|to|via)-${PALETTE}-\\d{2,3}(?![\\w-])`),
  'muted-tint': new RegExp(`${T}bg-muted/\\d+`),
  'text-lg': new RegExp(`${T}text-lg(?![\\w-])`),
  'vh-unit': new RegExp(`${T}(?:min-|max-)?h-\\[\\d+vh\\]`),
  'title-attribute': /<(?:[a-z][a-z0-9]*|Button|IconButton|Link)\s[^>]*\btitle=[{"]/,
  'native-select': /<select[\s>]/,
};
// Files where raw colours are the point.
const EXEMPT = { 'palette-colour': [/charts\.tsx$/, /globals\.css$/] };

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.tsx$/.test(name)) yield p;
  }
}

export function scan() {
  const counts = Object.fromEntries(Object.keys(RULES).map((k) => [k, 0]));
  for (const base of ['apps', 'packages']) {
    for (const f of walk(join(ROOT, base))) {
      const lines = readFileSync(f, 'utf8').split('\n');
      for (const line of lines) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        for (const [rule, re] of Object.entries(RULES)) {
          if (EXEMPT[rule]?.some((e) => e.test(f))) continue;
          if (re.test(line)) counts[rule]++;
        }
      }
    }
  }
  return counts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const counts = scan();
  if (process.argv.includes('--update')) {
    writeFileSync(BASELINE, JSON.stringify(counts, null, 2) + '\n');
    console.log(`ui-lint: baseline written to ${relative(ROOT, BASELINE)}`);
  } else {
    let base = {};
    try { base = JSON.parse(readFileSync(BASELINE, 'utf8')); } catch { /* no baseline yet */ }
    let warned = 0;
    for (const [rule, n] of Object.entries(counts)) {
      const b = base[rule] ?? 0;
      if (n > b) { warned++; console.warn(`ui-lint WARN ${rule}: ${n} lines (baseline ${b}, +${n - b})`); }
    }
    console.log(`ui-lint: ${warned ? `${warned} rule(s) above baseline (warn only)` : 'no rule above baseline'}`);
  }
}
