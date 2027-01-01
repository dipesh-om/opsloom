#!/usr/bin/env node
// Test catalog generator (02-interfaces §9, R16–R18).
//
//   node scripts/test-catalog.mjs [--check] [--no-results] [--root <dir>] [--out <dir>]
//
// Scans every suite at the §9 locations (scripts/lib/catalog/scan.mjs). Any scan error (an untagged test, an unknown
// tag, a pgTAP file without `@feature`/`@description`, a file that does not parse) is printed as
// `file:line  reason  test` and the run exits 1 without writing anything, in both modes.
//   --check       Prints `0 untagged tests · <n> tests in <m> files · <k> not run` and writes nothing.
//   (default)     Writes `<tag>.md` for each of the 20 FEATURE_TAGS plus `index.html` to the output directory,
//                 removes generated `*.md` pages there whose tag no longer exists (other files are left alone), and
//                 prints the totals, the not-run count and the orphaned results. It never overwrites or deletes a file
//                 it did not generate (a `<tag>.md` not starting `# Tests: `, an `index.html` without the catalog
//                 data): such a file makes it exit 2 before writing.
//   --no-results  Does not read `.test-results/`: every test is "not run".
//   --root <dir>  Repo root (default: the repo this script lives in).
//   --out <dir>   Output directory, relative to the root and inside it (default `docs/testing/catalog`).
// Exit codes: 0 ok, 1 scan errors, 2 bad arguments or a foreign file in the output directory.
//
// Output is deterministic: the same sources and result files give byte-identical pages. The only timestamps are the
// result files' mtimes (their "last run"), so re-running tests changes the pages and nothing else does. Files whose
// content did not change are not rewritten.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRepo } from './lib/catalog/scan.mjs';
import { mergeResults, parseJUnit, parseTap, sourceFor } from './lib/catalog/results.mjs';
import { renderFeatureMd } from './lib/catalog/render-md.mjs';
import { renderIndexHtml } from './lib/catalog/render-html.mjs';
import { FEATURE_TAGS } from './lib/catalog/tags.mjs';

const USAGE = 'usage: node scripts/test-catalog.mjs [--check] [--no-results] [--root <dir>] [--out <dir>]';
const RESULTS_DIR = '.test-results';
const DEFAULT_OUT = 'docs/testing/catalog';

/**
 * @param {string[]} argv  Arguments after the script name.
 * @param {{root: string; out: string; log: (s: string) => void}} io  Defaults for the repo root and output directory
 *   (both absolute), and where to print.
 * @returns {Promise<number>} The exit code.
 */
export async function run(argv, io) {
  const opts = parseArgs(argv);
  if ('error' in opts) {
    if (opts.error) io.log(opts.error);
    io.log(USAGE);
    return opts.help ? 0 : 2;
  }
  const root = opts.root ? path.resolve(io.root, opts.root) : io.root;
  const out = opts.out
    ? path.resolve(root, opts.out)
    : opts.root
      ? path.join(root, DEFAULT_OUT)
      : io.out;
  // The run deletes *.md in `out` that are not feature pages, so `out` must be a directory strictly inside the repo
  // (never the root itself, e.g. `--out .`, which would delete README.md and friends, nor anywhere outside it).
  const inside = path.relative(root, out);
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    io.log(`--out must be a directory inside the repo root (got ${opts.out ?? toPosix(out)})`);
    io.log(USAGE);
    return 2;
  }

  const scan = await scanRepo(root);
  if (scan.errors.length) {
    const errors = [...scan.errors].sort(
      (a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.reason, b.reason) || cmp(a.test ?? '', b.test ?? ''),
    );
    for (const e of errors) io.log(`${e.file}:${e.line}  ${e.reason}  ${e.test ?? ''}`.trimEnd());
    io.log(`${errors.length} untagged test(s)`);
    return 1;
  }

  const runs = opts.noResults ? [] : await readRuns(root, io.log);
  const catalog = mergeResults(scan, runs);
  const c = catalog.counts;

  if (opts.check) {
    io.log(`0 untagged tests · ${c.total} tests in ${catalog.files.length} files · ${c.not_run} not run`);
    return 0;
  }

  /** @type {[string, string][]} */
  const pages = FEATURE_TAGS.map((tag) => [`${tag}.md`, renderFeatureMd(tag, catalog)]);
  pages.push(['index.html', renderIndexHtml(catalog)]);
  // Only ever overwrite or delete files this script generated, so a mistaken `--out docs/reference/features` (or any other
  // directory with hand-written pages) is refused instead of clobbered.
  /** @type {Map<string, string | null>} */
  const existing = new Map();
  for (const [name] of pages) existing.set(name, await fsp.readFile(path.join(out, name), 'utf8').catch(() => null));
  const foreign = [...existing].filter(([name, old]) => old !== null && !isGenerated(name, old)).map(([name]) => name);
  if (foreign.length) {
    const rel = toPosix(path.relative(root, out));
    io.log(`refusing to overwrite files the catalog did not generate in ${rel}: ${foreign.join(', ')}`);
    return 2;
  }
  await fsp.mkdir(out, { recursive: true });
  let written = 0;
  for (const [name, content] of pages) {
    if (existing.get(name) === content) continue;
    await fsp.writeFile(path.join(out, name), content);
    written++;
  }
  const keep = new Set(pages.map(([name]) => name));
  const removed = [];
  for (const entry of (await fsp.readdir(out, { withFileTypes: true })).sort((a, b) => cmp(a.name, b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.md') || keep.has(entry.name)) continue;
    const file = path.join(out, entry.name);
    if (!isGenerated(entry.name, await fsp.readFile(file, 'utf8'))) continue;
    await fsp.rm(file);
    removed.push(entry.name);
  }

  const rel = toPosix(path.relative(root, out)) || '.';
  io.log(
    `${pages.length} files in ${rel} (${written} updated${removed.length ? `, removed ${removed.join(', ')}` : ''})`,
  );
  io.log(
    `${c.total} tests · ${c.passed} passed · ${c.failed} failed · ${c.skipped} skipped` +
      `${c.todo ? ` · ${c.todo} todo` : ''} · ${c.not_run} not run`,
  );
  io.log(
    catalog.sources.length
      ? `results: ${catalog.sources.map((s) => `${s.source} (${s.lastRun})`).join(', ')}`
      : 'results: none read',
  );
  if (catalog.orphans.length) {
    io.log(`${catalog.orphans.length} orphaned result(s) (no test claims them; not counted):`);
    for (const o of catalog.orphans) io.log(`  ${o.source}  ${o.file ?? '-'}  ${o.fullTitle}`);
  }
  if (catalog.warnings.length) {
    io.log(`${catalog.warnings.length} warning(s):`);
    for (const w of catalog.warnings) io.log(`  ${JSON.stringify(w)}`);
  }
  return 0;
}

/**
 * @param {string[]} argv
 * @returns {{check: boolean; noResults: boolean; root?: string; out?: string} | {error: string; help?: boolean}}
 */
function parseArgs(argv) {
  /** @type {{check: boolean; noResults: boolean; root?: string; out?: string}} */
  const opts = { check: false, noResults: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--no-results') opts.noResults = true;
    else if (a === '--root' || a === '--out') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) return { error: `${a} needs a directory` };
      opts[a === '--root' ? 'root' : 'out'] = v;
    } else if (a === '--help' || a === '-h') return { error: '', help: true };
    else return { error: `unknown argument: ${a}` };
  }
  return opts;
}

/**
 * Reads `<root>/.test-results/*` that RESULT_SOURCES knows (sourceFor), in file-name order.
 * @param {string} root @param {(s: string) => void} log
 */
async function readRuns(root, log) {
  const dir = path.join(root, RESULTS_DIR);
  const names = await fsp.readdir(dir).catch(() => /** @type {string[]} */ ([]));
  const runs = [];
  for (const name of names.sort(cmp)) {
    const ext = path.extname(name);
    if ((ext !== '.xml' && ext !== '.tap') || !sourceFor(name)) continue;
    const file = path.join(dir, name);
    const stat = await fsp.stat(file);
    if (!stat.isFile()) continue;
    const text = await fsp.readFile(file, 'utf8');
    try {
      const cases = ext === '.tap' ? parseTap(text, name) : parseJUnit(text, name);
      // The parsers are lenient and do not throw on truncated or foreign XML/TAP; a file that yields no cases is
      // almost always broken, so say so loudly (its tests then show as not run, never as passed).
      if (!cases.length) log(`warning: ${RESULTS_DIR}/${name} has no test cases (empty or unparseable?)`);
      runs.push({ source: name, mtime: stat.mtime.toISOString(), cases });
    } catch (err) {
      log(`skipped ${RESULTS_DIR}/${name}: ${/** @type {Error} */ (err).message}`);
    }
  }
  return runs;
}

/**
 * Whether a file in the output directory is one of ours: a feature page starts with `# Tests: `, the index page
 * carries the catalog's JSON island.
 * @param {string} name @param {string} content
 */
function isGenerated(name, content) {
  if (name.endsWith('.md')) return content.startsWith('# Tests: ');
  return content.includes('<script type="application/json" id="catalog-data">');
}

/** @param {string} a @param {string} b */
function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @param {string} p */
function toPosix(p) {
  return p.split(path.sep).join('/');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  run(process.argv.slice(2), { root, out: path.join(root, DEFAULT_OUT), log: (s) => console.log(s) }).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}
