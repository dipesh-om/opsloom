// Result collection for the test catalog (02-interfaces §9 result files in `.test-results/`).
//
// Reads what the runners wrote and merges it into the static scan (scan.mjs):
//   - JUnit XML from jest-junit (server-unit.xml, server-int.xml; options in apps/server's Jest configs), from
//     `node --test --test-reporter=junit` (<pkg>.xml, builder.xml, scripts.xml) and from Playwright (e2e.xml). A small
//     regex/state-machine reader handles the subset these emit: testsuites/testsuite/testcase/failure/error/skipped,
//     attributes, CDATA, comments and entities (named and numeric). No XML dependency.
//   - TAP from `scripts/db.mjs test --tap-out` (pgtap.tap): `# file: <name>` starts a file's group.
//
// Matching rules (mergeResults):
//   - A scanned test only looks at result sources that cover its kind and whose root contains its file, so the same
//     full title in packages/core and packages/forms never cross-matches.
//   - A result case matches by fullTitle, and by file too when the case carries one.
//   - `each` tests (test.each, template-literal titles, e.g. in loops) turn their title into a regex (`$name`, `%s`, `%d`, …,
//     and the scanner's `…` match any text) and aggregate every expanded case: any failed → failed, else any passed →
//     passed, else skipped; `count`/`failed` say how many. Exact matches are taken first, so a literal test and a
//     template never share a case; then templates claim cases exclusively, most specific (longest static text) first.
//   - The same full title twice in one file: a `duplicate_title` warning is listed. Literal copies share the matching
//     cases out in result order (one each, the last copy takes any extra), so nothing is counted twice; a repeated
//     template's later copy gets none.
//   - No case → `not_run` (never passed); a `todo` test is `todo` whatever the runner said; a case no test claims is
//     an orphan (listed, not counted).
//   - pgTAP assertions only exist in the TAP: each distinct description becomes a CatalogTest under its file's tag
//     (kind `pgtap`, line null); assertions without a description are `undescribed_assertion` warnings.

import path from 'node:path';

/**
 * @typedef {import('./scan.mjs').Kind} Kind
 * @typedef {import('./scan.mjs').CatalogTest} CatalogTest
 * @typedef {import('./scan.mjs').CatalogFile} CatalogFile
 * @typedef {import('./scan.mjs').ScanError} ScanError
 * @typedef {import('./scan.mjs').ScanResult} ScanResult
 */

/**
 * A result file and the tests it speaks for.
 * @typedef {object} ResultSource
 * @property {string} file  File name in `.test-results/`; `<pkg>.xml` stands for any package's file (see sourceFor).
 * @property {Kind | Kind[]} kind  Kinds of CatalogTest the file reports on.
 * @property {string} root  Repo-relative directory that contains every test file the source reports on.
 * @property {string} [base]  Directory the runner writes `file` paths relative to (jest-junit: its cwd; Playwright:
 *   its testDir); parseJUnit prefixes it to make them repo-relative.
 */

/** @type {readonly ResultSource[]} */
export const RESULT_SOURCES = Object.freeze([
  { file: 'pgtap.tap', kind: 'pgtap', root: 'db/tests' },
  { file: 'server-unit.xml', kind: 'server-unit', root: 'apps/server/src', base: 'apps/server' },
  { file: 'server-int.xml', kind: ['server-int', 'contract'], root: 'apps/server/test', base: 'apps/server' },
  { file: '<pkg>.xml', kind: 'package-unit', root: 'packages/<pkg>' },
  { file: 'builder.xml', kind: 'app-unit', root: 'apps/builder/src' }, // decision C17/F-P6
  { file: 'e2e.xml', kind: 'e2e', root: 'scripts/e2e', base: 'scripts/e2e/tests' },
  { file: 'scripts.xml', kind: 'scripts', root: 'scripts' }, // decision C-1
]);

/**
 * The RESULT_SOURCES entry for a result file name, with `<pkg>` filled in (`types.xml` → root `packages/types`).
 * @param {string} file
 * @returns {ResultSource | null}
 */
export function sourceFor(file) {
  const fixed = RESULT_SOURCES.find((s) => s.file === file);
  if (fixed) return fixed;
  const pkg = file.match(/^([a-z0-9][a-z0-9._-]*)\.xml$/)?.[1];
  if (!pkg) return null;
  const tpl = /** @type {ResultSource} */ (RESULT_SOURCES.find((s) => s.file === '<pkg>.xml'));
  return { ...tpl, file, root: tpl.root.replace('<pkg>', pkg) };
}

/**
 * One test outcome as a runner reported it.
 * @typedef {object} ResultCase
 * @property {string} source  Result file name (`server-int.xml`, `pgtap.tap`, …).
 * @property {string | null} file  Repo-relative test file when the format says (jest-junit `file`, Playwright suite
 *   path, TAP `# file:`); null for node --test.
 * @property {string} fullTitle  Suite titles and test name joined by ` › `, each without its `[tag] ` prefix — the
 *   same shape as CatalogTest.fullTitle. For TAP, the assertion description ('' when it has none).
 * @property {'passed'|'failed'|'skipped'} status
 * @property {number | null} durationMs
 * @property {string} [message]  Failures only: the failure message (text before the stack trace, ≤ 1000 chars).
 * @property {number} [number]  TAP only: the assertion number.
 * @property {true} [suiteError]  jest-junit only: the file failed to run at all (reportTestSuiteErrors).
 */

/**
 * @typedef {'passed'|'failed'|'skipped'|'todo'|'not_run'} TestStatus
 */

/**
 * A scanned (or, for pgTAP, TAP-derived) test with its merged result. Keeps every CatalogTest field.
 * @typedef {object} MergedTest
 * @property {string} id  `${file}::${fullTitle}`.
 * @property {Kind} kind
 * @property {string} file  Repo-relative path.
 * @property {number | null} line  1-based line of the test call; null for pgTAP assertions.
 * @property {string} tag  One of FEATURE_TAGS.
 * @property {string[]} suite  Enclosing suite titles without `[tag] ` prefixes ([] for pgTAP).
 * @property {string} name  Test title (the assertion description for pgTAP; for an each test, the template).
 * @property {string} fullTitle  `suite › … › name`.
 * @property {boolean} each  Parameterised title (template); its results are aggregated.
 * @property {boolean} skipped  Statically skipped (`.skip`, `.fixme`, `{skip}`, or a skipped suite).
 * @property {boolean} todo  `.todo` / `{todo}`.
 * @property {TestStatus} status  todo if `todo`; not_run if no case matched; else failed if any matched case failed,
 *   passed if any passed, otherwise skipped.
 * @property {number} count  Matched result cases (expanded each rows, repeated TAP descriptions); 0 when not_run.
 * @property {number} failed  How many of those failed.
 * @property {number | null} durationMs  Sum of the matched cases' durations; null when none reported one.
 * @property {string} [message]  First failure message, when a matched case failed and had one.
 * @property {string | null} source  Result file the cases came from; null when not_run.
 */

/**
 * @typedef {{kind: 'undescribed_assertion'; source: string; file: string; number: number | null;
 *     status: 'passed'|'failed'|'skipped'}
 *   | {kind: 'plan_mismatch'; source: string; file: string; planned: number; ran: number}
 *   | {kind: 'suite_error'; source: string; file: string | null; message: string | null}
 *   | {kind: 'duplicate_title'; source: null; file: string; fullTitle: string; lines: number[]}} CatalogWarning
 *   undescribed_assertion: a pgTAP assertion with no description (not a catalog test).
 *   plan_mismatch: a pgTAP file ran a different number of assertions than its `select plan(n)`.
 *   suite_error: a Jest suite failed to run (its tests stay not_run).
 *   duplicate_title: one file declares the same full title more than once (lines in scan order). Literal copies get
 *     the matching cases one each in result order (the last copy any extra); a repeated template's later copy gets
 *     none. Not a result file's fault, hence source null.
 */

/**
 * One result file that was read.
 * @typedef {object} SourceSummary
 * @property {string} source  File name in `.test-results/`.
 * @property {Kind | Kind[] | null} kind  From RESULT_SOURCES (null: unknown file; all its cases are orphans).
 * @property {string | null} root
 * @property {string} lastRun  The result file's mtime (ISO 8601), as given in `runs`.
 * @property {number} cases  Cases in the file.
 * @property {number} matched  Cases that matched a test (or were a warning, e.g. undescribed or suite errors).
 * @property {number} orphans  Cases no test claims.
 */

/**
 * @typedef {{total: number; passed: number; failed: number; skipped: number; todo: number; not_run: number}} StatusCounts
 */

/**
 * What the renderers consume.
 * @typedef {object} MergedCatalog
 * @property {MergedTest[]} tests  In file order (scan.files order), each file's tests in source (or TAP) order. A
 *   pgTAP file without any TAP output appears as one entry with `fullTitle` '' (name = its description or file name),
 *   status not_run, so it is counted as not run.
 * @property {CatalogFile[]} files  scan.files, unchanged (tag, description, plan per file).
 * @property {ScanError[]} errors  scan.errors, unchanged.
 * @property {ResultCase[]} orphans  Cases no test claims (stale results); listed, not counted.
 * @property {CatalogWarning[]} warnings
 * @property {SourceSummary[]} sources  One per run, sorted by `source`.
 * @property {StatusCounts} counts  Over `tests` (an each template counts once).
 */

const TITLE_SEP = ' › ';
const TAG_PREFIX = /^\[[a-z-]+\] /; // the same rule as scan.mjs (track C plan, Task 1)
const SUITE_ERROR_CLASS = 'Test suite failed to run';
const MAX_MESSAGE = 1000;

// ---------------------------------------------------------------------------------------------------------------
// XML subset reader

/** @typedef {{name: string; attrs: Record<string, string>; children: XmlEl[]; text: string}} XmlEl */

const TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const ATTR = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY = /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi;
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** @param {string} s */
function decode(s) {
  return s.replace(ENTITY, (m, hex, dec, named) => {
    if (named) return NAMED[/** @type {keyof NAMED} */ (named.toLowerCase())];
    const cp = hex ? parseInt(hex, 16) : Number(dec);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

/** @param {string} xml @returns {XmlEl} */
function readXml(xml) {
  /** @type {XmlEl} */
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  for (const m of xml.matchAll(TOKEN)) {
    const top = stack[stack.length - 1];
    const [, cdata, close, open, attrText, selfClose, text] = m;
    if (cdata !== undefined) top.text += cdata;
    else if (text !== undefined) top.text += decode(text);
    else if (close) {
      const at = stack.findLastIndex((el) => el.name === close);
      if (at > 0) stack.length = at;
    } else if (open) {
      /** @type {XmlEl} */
      const el = { name: open, attrs: {}, children: [], text: '' };
      for (const a of attrText.matchAll(ATTR)) el.attrs[a[1]] = decode(a[2] ?? a[3]);
      top.children.push(el);
      if (!selfClose) stack.push(el);
    }
  }
  return root;
}

// ---------------------------------------------------------------------------------------------------------------
// JUnit

/**
 * Reads a JUnit XML result file.
 * @param {string} xml
 * @param {string} source  Its file name, e.g. `server-int.xml` (selects `base` for file paths).
 * @returns {ResultCase[]}
 */
export function parseJUnit(xml, source) {
  const src = sourceFor(source);
  /** @type {ResultCase[]} */
  const out = [];
  /** @param {XmlEl} el @param {string[]} suites */
  const walk = (el, suites) => {
    for (const child of el.children) {
      if (child.name === 'testsuites') walk(child, suites);
      else if (child.name === 'testsuite') walk(child, [...suites, nameText(child.attrs.name ?? '')]);
      else if (child.name === 'testcase') out.push(junitCase(child, suites, source, src));
    }
  };
  walk(readXml(xml), []);
  return out;
}

/**
 * @param {XmlEl} tc @param {string[]} suites @param {string} source @param {ResultSource | null} src
 * @returns {ResultCase}
 */
function junitCase(tc, suites, source, src) {
  const name = nameText(tc.attrs.name ?? '');
  const classname = nameText(tc.attrs.classname ?? '');
  const suiteError = classname === SUITE_ERROR_CLASS;
  const rawFile =
    tc.attrs.file || (isPath(classname) ? classname : null) || [...suites].reverse().find(isPath) || null;

  const parts = suites.filter((s) => s && !isPath(s));
  // jest-junit puts the describe chain in classname; node --test writes 'test'; Playwright the file path.
  if (classname && !isPath(classname) && classname !== 'test' && classname !== name && !suiteError) parts.push(classname);
  parts.push(name);
  const fullTitle = suiteError
    ? SUITE_ERROR_CLASS
    : parts
        .flatMap((p) => p.split(TITLE_SEP))
        // suite titles lose their `[tag] ` prefix (as in scan.mjs); the test's own title is kept verbatim
        .map((p, i, all) => (i < all.length - 1 ? p.replace(TAG_PREFIX, '') : p))
        .join(TITLE_SEP);

  const seconds = Number.parseFloat(tc.attrs.time ?? '');
  /** @type {ResultCase} */
  const c = {
    source,
    file: resolveFile(rawFile, src),
    fullTitle,
    status: 'passed',
    durationMs: Number.isFinite(seconds) ? Math.round(seconds * 1e6) / 1e3 : null,
  };
  const failure = tc.children.find((e) => e.name === 'failure' || e.name === 'error');
  if (failure) {
    c.status = 'failed';
    const message = failureMessage(failure);
    if (message) c.message = message;
  } else if (tc.children.some((e) => e.name === 'skipped')) c.status = 'skipped';
  if (suiteError) c.suiteError = true;
  return c;
}

// node --test escapes `"` in names twice (`&amp;quot;`); after one decode the literal `&quot;` is left.
function nameText(s) {
  return s.replaceAll('&quot;', '"');
}

function isPath(s) {
  return /^[^\s]+\.[cm]?[jt]sx?$/.test(s);
}

/** @param {string | null} raw @param {ResultSource | null} src */
function resolveFile(raw, src) {
  if (!raw) return null;
  let file = path.posix.normalize(raw.replaceAll('\\', '/'));
  if (src?.base && !file.startsWith(`${src.root}/`)) {
    if (path.posix.isAbsolute(file)) {
      const at = file.indexOf(`/${src.root}/`);
      if (at >= 0) file = file.slice(at + 1);
    } else file = path.posix.join(src.base, file);
  }
  return file;
}

/** @param {XmlEl} el */
function failureMessage(el) {
  const text = el.attrs.message?.trim() || beforeStack(el.text);
  return text ? text.slice(0, MAX_MESSAGE) : null;
}

/** @param {string} text */
function beforeStack(text) {
  const at = text.search(/^\s+at /m);
  return (at >= 0 ? text.slice(0, at) : text).trim();
}

// ---------------------------------------------------------------------------------------------------------------
// TAP

const TAP_TEST = /^(not ok|ok)\b[ \t]*(\d+)?[ \t]*(.*)$/;
const TAP_DIRECTIVE = /(?:^|\s+)#\s*(SKIP|TODO)\b.*$/i;

/**
 * Reads the combined TAP of `scripts/db.mjs test --tap-out`.
 * @param {string} tap
 * @param {string} [source]
 * @returns {ResultCase[]}
 */
export function parseTap(tap, source = 'pgtap.tap') {
  /** @type {ResultCase[]} */
  const out = [];
  /** @type {string | null} */
  let file = null;
  /** @type {ResultCase | null} */
  let failed = null;
  /** @type {string[]} */
  let diag = [];
  const flush = () => {
    if (failed && diag.length) {
      const indent = Math.min(...diag.map((l) => l.match(/^ */)[0].length));
      failed.message = diag
        .map((l) => l.slice(indent))
        .join('\n')
        .slice(0, MAX_MESSAGE);
    }
    failed = null;
    diag = [];
  };
  for (const line of tap.split(/\r?\n/)) {
    if (failed && /^#\s{2,}\S/.test(line)) {
      diag.push(line.slice(1).trimEnd());
      continue;
    }
    flush();
    const f = line.match(/^#\s*file:\s*(.+?)\s*$/);
    if (f) {
      file = `db/tests/${path.posix.basename(f[1])}`;
      continue;
    }
    const t = line.match(TAP_TEST);
    if (!t) continue;
    let rest = t[3].replace(/^-\s*/, '');
    const directive = rest.match(TAP_DIRECTIVE);
    if (directive) rest = rest.slice(0, directive.index);
    /** @type {ResultCase} */
    const c = {
      source,
      file,
      fullTitle: rest.trim(),
      status: directive ? 'skipped' : t[1] === 'ok' ? 'passed' : 'failed',
      durationMs: null,
    };
    if (t[2]) c.number = Number(t[2]);
    out.push(c);
    if (c.status === 'failed') failed = c;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Merge

const PLACEHOLDER = /\$[A-Za-z_$][\w$]*(?:\.[\w$]+)*|%[sdifjoOp#]|%%|…/g;

/** @param {string} template */
function templateRegex(template) {
  let re = '';
  let last = 0;
  for (const m of template.matchAll(PLACEHOLDER)) {
    re += escapeRe(template.slice(last, m.index)) + (m[0] === '%%' ? '%' : '.+?');
    last = m.index + m[0].length;
  }
  re += escapeRe(template.slice(last));
  return new RegExp(`^${re}$`, 's');
}

/** Characters of a template that are not placeholders (a fully dynamic `…` title has none). @param {string} template */
function staticLength(template) {
  return template.replace(PLACEHOLDER, '').length;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const kindsOf = (info) => (info ? [info.kind].flat() : []);
const under = (file, root) => file.startsWith(`${root}/`);

/**
 * Merges result runs into the scan.
 * @param {ScanResult} scan
 * @param {{source: string; mtime: string; cases: ResultCase[]}[]} runs  One per result file read; `mtime` is the
 *   file's modification time (ISO 8601).
 * @returns {MergedCatalog}
 */
export function mergeResults(scan, runs) {
  const srcs = runs.map((run) => ({
    run,
    info: sourceFor(run.source),
    claimed: run.cases.map(() => false),
  }));
  /** @type {CatalogWarning[]} */
  const warnings = [];

  const candidates = (kind, file) => srcs.filter((s) => kindsOf(s.info).includes(kind) && under(file, s.info.root));
  const fileOk = (c, file) => c.file === null || c.file === file;

  // Scanned (TS/JS) tests: exact titles first, then each templates over what is left. Literal tests that share an id
  // (the same full title twice in one file) share its cases out in result order, one each, the last copy taking any
  // extra, so no case is counted twice. Template matching is exclusive too: templates go most specific first (longest
  // static text, then scan order) and a case one template claimed is not offered to another.
  /** @type {Map<CatalogTest, {src: typeof srcs[number]; c: ResultCase}[]>} */
  const matched = new Map();
  const scanned = scan.tests.filter((t) => t.kind !== 'pgtap');
  /** @type {Map<string, CatalogTest[]>} */
  const byId = new Map();
  for (const t of scanned) byId.set(t.id, [...(byId.get(t.id) ?? []), t]);
  for (const t of scanned) {
    if (matched.has(t)) continue;
    const list = [];
    for (const s of candidates(t.kind, t.file)) {
      s.run.cases.forEach((c, i) => {
        if (!c.suiteError && (!t.each || !s.claimed[i]) && fileOk(c, t.file) && c.fullTitle === t.fullTitle) {
          list.push({ src: s, c });
          s.claimed[i] = true;
        }
      });
    }
    const copies = /** @type {CatalogTest[]} */ (byId.get(t.id)).filter((x) => !x.each);
    if (t.each || copies.length < 2) matched.set(t, list);
    else copies.forEach((x, k) => matched.set(x, k < copies.length - 1 ? list.slice(k, k + 1) : list.slice(k)));
  }
  const templates = scanned
    .map((t, i) => ({ t, i, weight: staticLength(t.fullTitle) }))
    .filter((x) => x.t.each)
    .sort((a, b) => b.weight - a.weight || a.i - b.i);
  for (const { t } of templates) {
    const re = templateRegex(t.fullTitle);
    const list = /** @type {any[]} */ (matched.get(t));
    for (const s of candidates(t.kind, t.file)) {
      s.run.cases.forEach((c, i) => {
        if (!s.claimed[i] && !c.suiteError && fileOk(c, t.file) && re.test(c.fullTitle)) {
          list.push({ src: s, c });
          s.claimed[i] = true;
        }
      });
    }
  }

  // The same id twice in one file (e.g. a copy-pasted test): the runner's cases cannot say which copy they belong to,
  // so the split above is a guess (and a repeated template's later copy got nothing). Warn.
  /** @type {CatalogWarning[]} */
  const duplicates = [];
  for (const [, same] of byId) {
    if (same.length < 2) continue;
    duplicates.push({
      kind: 'duplicate_title',
      source: null,
      file: same[0].file,
      fullTitle: same[0].fullTitle,
      lines: same.map((t) => t.line),
    });
  }

  // Jest suites that failed to run: a warning each; their tests are simply not run.
  for (const s of srcs) {
    s.run.cases.forEach((c, i) => {
      if (!c.suiteError) return;
      s.claimed[i] = true;
      warnings.push({ kind: 'suite_error', source: s.run.source, file: c.file, message: c.message ?? null });
    });
  }

  /** @type {MergedTest[]} */
  const tests = [];
  const order = [...new Set([...scan.files.map((f) => f.file), ...scanned.map((t) => t.file)])];
  const pgFiles = new Map(scan.files.filter((f) => f.kind === 'pgtap').map((f) => [f.file, f]));
  const pgWarnings = [];
  for (const file of order) {
    const pg = pgFiles.get(file);
    if (pg) tests.push(...pgTapTests(pg, candidates('pgtap', file), pgWarnings));
    else for (const t of scanned) if (t.file === file) tests.push(finish(t, /** @type {any[]} */ (matched.get(t))));
  }
  warnings.unshift(...pgWarnings);
  warnings.push(...duplicates);

  const orphans = srcs.flatMap((s) => s.run.cases.filter((_, i) => !s.claimed[i]));
  const sources = srcs
    .map((s) => {
      const orphaned = s.claimed.filter((x) => !x).length;
      return {
        source: s.run.source,
        kind: s.info?.kind ?? null,
        root: s.info?.root ?? null,
        lastRun: s.run.mtime,
        cases: s.run.cases.length,
        matched: s.run.cases.length - orphaned,
        orphans: orphaned,
      };
    })
    .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));

  return { tests, files: scan.files, errors: scan.errors, orphans, warnings, sources, counts: countStatuses(tests) };
}

/**
 * The TAP cases of one pgTAP file as tests: one per distinct description, in TAP order.
 * @param {CatalogFile} pg @param {any[]} srcs @param {CatalogWarning[]} warnings
 * @returns {MergedTest[]}
 */
function pgTapTests(pg, srcs, warnings) {
  if (!pg.tag) return []; // a file with a scan error: its cases stay unclaimed and show as orphans
  /** @type {Map<string, {src: any; c: ResultCase}[]>} */
  const groups = new Map();
  let ran = 0;
  let source = null;
  for (const s of srcs) {
    s.run.cases.forEach((c, i) => {
      if (c.file !== pg.file) return;
      s.claimed[i] = true;
      ran++;
      source ??= s.run.source;
      if (!c.fullTitle) {
        warnings.push({
          kind: 'undescribed_assertion',
          source: s.run.source,
          file: pg.file,
          number: c.number ?? null,
          status: c.status,
        });
        return;
      }
      if (!groups.has(c.fullTitle)) groups.set(c.fullTitle, []);
      groups.get(c.fullTitle)?.push({ src: s, c });
    });
  }
  if (ran && pg.plan !== undefined && ran !== pg.plan) {
    warnings.push({ kind: 'plan_mismatch', source: /** @type {string} */ (source), file: pg.file, planned: pg.plan, ran });
  }
  const base = (fullTitle, name) => ({
    id: `${pg.file}::${fullTitle}`,
    kind: /** @type {Kind} */ ('pgtap'),
    file: pg.file,
    line: null,
    tag: /** @type {string} */ (pg.tag),
    suite: [],
    name,
    fullTitle,
    each: false,
    skipped: false,
    todo: false,
  });
  if (!groups.size && !ran) return [finish(base('', pg.description ?? path.posix.basename(pg.file)), [])];
  return [...groups].map(([title, list]) => {
    const t = base(title, title);
    t.skipped = list.every((m) => m.c.status === 'skipped');
    return finish(t, list);
  });
}

/**
 * @param {CatalogTest | Omit<CatalogTest, 'line'> & {line: number | null}} t
 * @param {{src: any; c: ResultCase}[]} list
 * @returns {MergedTest}
 */
function finish(t, list) {
  const failed = list.filter((m) => m.c.status === 'failed');
  /** @type {TestStatus} */
  let status;
  if (t.todo) status = 'todo';
  else if (!list.length) status = 'not_run';
  else if (failed.length) status = 'failed';
  else if (list.some((m) => m.c.status === 'passed')) status = 'passed';
  else status = 'skipped';
  const durations = list.map((m) => m.c.durationMs).filter((d) => d !== null);
  /** @type {MergedTest} */
  const out = {
    ...t,
    status,
    count: list.length,
    failed: failed.length,
    durationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) * 1e3) / 1e3 : null,
    source: list[0]?.src.run.source ?? null,
  };
  const message = failed.find((m) => m.c.message)?.c.message;
  if (message) out.message = message;
  return out;
}

/**
 * Status counts over a list of merged tests (renderers use it per tag).
 * @param {MergedTest[]} tests
 * @returns {StatusCounts}
 */
export function countStatuses(tests) {
  const counts = { total: tests.length, passed: 0, failed: 0, skipped: 0, todo: 0, not_run: 0 };
  for (const t of tests) counts[t.status]++;
  return counts;
}
