// Static test scanner for the test catalog (02-interfaces §9).
//
// Finds every suite file at the §9 locations and reads its tests without running anything:
//   - TS/JS suites (Jest, node:test, Playwright) are parsed with the TypeScript compiler API. A test is a call to
//     `test`/`it` (plus `.each(...)`, `.skip`, `.only`, `.todo`, `.concurrent`, `.fixme`); a suite is `describe` or
//     Playwright's `test.describe` (plus modifiers). A test's tag comes from the innermost enclosing suite whose title
//     starts with `[<tag>] `; no such suite → `untagged`, a tag outside FEATURE_TAGS → `unknown_tag`. A `const`
//     alias of those (`const describeSession = URL ? describe : describe.skip`) counts as the aliased call.
//   - pgTAP files carry `-- @feature <tag>` and `-- @description <text>` in their first 5 lines; their individual
//     assertions only exist in the TAP output, so here a pgTAP file is just a file entry (tag, description, plan).
//
// Output is deterministic: files sorted by path, tests in source order.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { FEATURE_TAGS } from './tags.mjs';

/** @typedef {'pgtap'|'server-unit'|'server-int'|'contract'|'package-unit'|'app-unit'|'scripts'|'e2e'} Kind */
/**
 * @typedef {{id: string; kind: Kind; file: string; line: number; tag: string; suite: string[]; name: string;
 *   fullTitle: string; each: boolean; skipped: boolean; todo: boolean}} CatalogTest
 * @typedef {{file: string; line: number; test: string | null;
 *   reason: 'untagged'|'unknown_tag'|'missing_description'|'parse_error'}} ScanError
 * @typedef {{file: string; kind: Kind; tag: string | null; description?: string; plan?: number}} CatalogFile
 * @typedef {{tests: CatalogTest[]; files: CatalogFile[]; errors: ScanError[]}} ScanResult
 */

export const KINDS = /** @type {const} */ ([
  'pgtap',
  'server-unit',
  'server-int',
  'contract',
  'package-unit',
  'app-unit',
  'scripts',
  'e2e',
]);

/** @type {Record<Kind, string[]>} Suite locations per kind, relative to the repo root (02 §9). */
export const SUITE_GLOBS = {
  pgtap: ['db/tests/*.test.sql'],
  'server-unit': ['apps/server/src/**/*.spec.ts'],
  'server-int': ['apps/server/test/integration/**/*.int-spec.ts'],
  contract: ['apps/server/test/contract/**/*.contract-spec.ts'],
  'package-unit': ['packages/*/src/**/*.test.ts'],
  'app-unit': ['apps/builder/src/**/*.test.ts'], // decision C17/F-P6
  scripts: ['scripts/**/*.test.{mjs,ts}'], // decision C-1
  e2e: ['scripts/e2e/tests/**/*.e2e.ts'],
};

// Never scanned: dependencies, and the scanner's own fixtures (which imitate broken suites on purpose).
const EXCLUDED_DIR = /(^|\/)(node_modules|fixtures)(\/|$)/;

const TAG_PREFIX = /^\[([a-z-]+)\] /;
const TEST_MODIFIERS = new Set(['each', 'skip', 'only', 'todo', 'concurrent', 'fixme']);
const SUITE_MODIFIERS = new Set(['each', 'skip', 'only', 'todo', 'concurrent', 'fixme', 'serial', 'parallel']);
const TITLE_SEP = ' › ';

/**
 * Finds and scans every suite file under `root`.
 * @param {string} root
 * @returns {Promise<ScanResult>}
 */
export async function scanRepo(root) {
  /** @type {Map<string, Kind>} */
  const found = new Map();
  for (const kind of KINDS) {
    for (const pattern of SUITE_GLOBS[kind]) {
      for (const rel of fs.globSync(pattern, {
        cwd: root,
        exclude: (p) => EXCLUDED_DIR.test(toPosix(p)),
      })) {
        const file = toPosix(rel);
        if (!EXCLUDED_DIR.test(file) && !found.has(file)) found.set(file, kind);
      }
    }
  }
  /** @type {ScanResult} */
  const out = { tests: [], files: [], errors: [] };
  for (const file of [...found.keys()].sort()) {
    const source = await fsp.readFile(path.join(root, file), 'utf8');
    const r = scanFile(file, source, /** @type {Kind} */ (found.get(file)));
    out.tests.push(...r.tests);
    out.files.push(...r.files);
    out.errors.push(...r.errors);
  }
  return out;
}

/**
 * Scans one suite file. `file` is used verbatim (repo-relative, forward slashes) in every entry.
 * Besides the frozen `{tests, errors}`, the result carries `files`: the one file entry scanRepo lists.
 * @param {string} file
 * @param {string} source
 * @param {Kind} kind
 * @returns {{tests: CatalogTest[]; errors: ScanError[]; files: CatalogFile[]}}
 */
export function scanFile(file, source, kind) {
  file = toPosix(file);
  return kind === 'pgtap' ? scanPgTap(file, source) : scanScript(file, source, kind);
}

// ---------------------------------------------------------------------------------------------------------------
// pgTAP

function scanPgTap(file, source) {
  /** @type {ScanError[]} */
  const errors = [];
  const head = source.split('\n').slice(0, 5);
  let tag = null;
  let description;
  let featureLine = 0;
  head.forEach((line, i) => {
    const f = line.match(/^--\s*@feature\s+(\S+)\s*$/);
    if (f && !featureLine) {
      featureLine = i + 1;
      tag = f[1];
    }
    const d = line.match(/^--\s*@description\s+(.*\S)\s*$/);
    if (d && description === undefined) description = d[1];
  });
  if (!featureLine) errors.push({ file, line: 1, test: null, reason: 'untagged' });
  else if (!FEATURE_TAGS.includes(tag)) {
    errors.push({ file, line: featureLine, test: null, reason: 'unknown_tag' });
    tag = null;
  }
  if (description === undefined) errors.push({ file, line: 1, test: null, reason: 'missing_description' });

  /** @type {CatalogFile} */
  const entry = { file, kind: 'pgtap', tag };
  if (description !== undefined) entry.description = description;
  const plan = source.match(/\bselect\s+plan\s*\(\s*(\d+)\s*\)/i);
  if (plan) entry.plan = Number(plan[1]);
  return { tests: [], errors, files: [entry] };
}

// ---------------------------------------------------------------------------------------------------------------
// TS/JS suites

/**
 * @typedef {{title: string; each: boolean; skipped: boolean; todo: boolean}} SuiteFrame
 */

function scanScript(file, source, kind) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  /** @type {CatalogTest[]} */
  const tests = [];
  /** @type {ScanError[]} */
  const errors = [];

  // Syntax errors (internal but long-stable field): reported, and the parse still yields what it can.
  const diag = /** @type {any} */ (sf).parseDiagnostics?.[0];
  if (diag)
    errors.push({
      file,
      line: sf.getLineAndCharacterOfPosition(diag.start ?? 0).line + 1,
      test: null,
      reason: 'parse_error',
    });

  const aliases = collectAliases(sf);

  /** @param {ts.Node} node @param {SuiteFrame[]} stack */
  function visit(node, stack) {
    if (ts.isCallExpression(node)) {
      const call = classify(node, aliases);
      if (call?.role === 'suite') {
        const frame = {
          title: call.title.text,
          each: call.each || call.title.dynamic,
          skipped: call.skipped,
          todo: call.todo,
        };
        for (const arg of node.arguments) visit(arg, [...stack, frame]);
        return;
      }
      if (call?.role === 'test') {
        record(node, call, stack);
        return; // test bodies hold assertions, annotations and steps, not more tests
      }
    }
    ts.forEachChild(node, (child) => visit(child, stack));
  }

  function record(node, call, stack) {
    const suite = stack.map((s) => s.title.replace(TAG_PREFIX, ''));
    const name = call.title.text;
    const fullTitle = [...suite, name].join(TITLE_SEP);
    const line = lineOf(node);
    const tagged = [...stack].reverse().find((s) => TAG_PREFIX.test(s.title));
    if (!tagged) return void errors.push({ file, line, test: fullTitle, reason: 'untagged' });
    const tag = tagged.title.match(TAG_PREFIX)[1];
    if (!FEATURE_TAGS.includes(tag)) return void errors.push({ file, line, test: fullTitle, reason: 'unknown_tag' });
    tests.push({
      id: `${file}::${fullTitle}`,
      kind,
      file,
      line,
      tag,
      suite,
      name,
      fullTitle,
      each: call.each || call.title.dynamic || stack.some((s) => s.each),
      skipped: call.skipped || stack.some((s) => s.skipped),
      todo: call.todo || stack.some((s) => s.todo),
    });
  }

  visit(sf, []);

  const tags = [...new Set(tests.map((t) => t.tag))];
  return { tests, errors, files: [{ file, kind, tag: tags.length === 1 ? tags[0] : null }] };
}

/**
 * Recognises a test or suite call and reads its title and modifiers; anything else (hooks, `test.step`,
 * `test.describe.configure`, Playwright's `test.skip(condition)` annotation, …) returns null.
 * @param {ts.CallExpression} node
 * @param {Map<string, Alias>} aliases
 */
function classify(node, aliases) {
  let callee = node.expression;
  let each = false;
  // `test.each(table)(title, fn)` and `test.each\`table\`(title, fn)`: the callee is itself the `.each` call.
  if (ts.isCallExpression(callee)) callee = callee.expression;
  else if (ts.isTaggedTemplateExpression(callee)) callee = callee.tag;
  if (callee !== node.expression) {
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'each') return null;
    each = true;
  }

  const names = [];
  while (ts.isPropertyAccessExpression(callee)) {
    names.unshift(callee.name.text);
    callee = callee.expression;
  }
  if (!ts.isIdentifier(callee)) return null;
  let root = callee.text;
  const alias = aliases.get(root);
  if (alias) {
    root = alias.root;
    names.unshift(...alias.names);
  }

  let role;
  let mods;
  if (root === 'describe') [role, mods] = ['suite', names];
  else if (root === 'test' && names[0] === 'describe') [role, mods] = ['suite', names.slice(1)];
  else if (root === 'test' || root === 'it') [role, mods] = ['test', names];
  else return null;
  const allowed = role === 'suite' ? SUITE_MODIFIERS : TEST_MODIFIERS;
  if (!mods.every((m) => allowed.has(m))) return null;
  if (mods.includes('each') && !each) return null; // the bare `test.each(table)` call; the outer call is the test

  const [first, ...rest] = node.arguments;
  if (!first) return null;
  const title = titleOf(first);
  // A non-literal title only counts next to a callback, so `test.skip(!process.env.X, 'reason')` is not a test.
  if (title.dynamic && !isLiteral(first) && !rest.some(isFunction)) return null;

  const options = rest.find(ts.isObjectLiteralExpression);
  return {
    role,
    title,
    each,
    skipped: mods.includes('skip') || mods.includes('fixme') || optionSet(options, 'skip'),
    todo: mods.includes('todo') || optionSet(options, 'todo'),
  };
}

/** @typedef {{root: string; names: string[]}} Alias */

/**
 * `const x = describe.skip` or `const x = cond ? describe : describe.skip` anywhere in the file. For a conditional,
 * both branches must be the same kind of call and the alias takes the unskipped branch (the test may well run).
 * @param {ts.SourceFile} sf
 * @returns {Map<string, Alias>}
 */
function collectAliases(sf) {
  const out = new Map();
  const chain = (expr) => {
    const names = [];
    while (ts.isPropertyAccessExpression(expr)) {
      names.unshift(expr.name.text);
      expr = expr.expression;
    }
    return ts.isIdentifier(expr) && ['test', 'it', 'describe'].includes(expr.text) ? { root: expr.text, names } : null;
  };
  const suiteLike = (a) => a.root === 'describe' || (a.root === 'test' && a.names[0] === 'describe');
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init = node.initializer;
      while (ts.isParenthesizedExpression(init)) init = init.expression;
      let alias = null;
      if (ts.isConditionalExpression(init)) {
        const [a, b] = [chain(init.whenTrue), chain(init.whenFalse)];
        if (a && b && suiteLike(a) === suiteLike(b)) {
          alias = [a, b].find((x) => !x.names.some((n) => n === 'skip' || n === 'fixme')) ?? a;
        }
      } else alias = chain(init);
      if (alias) out.set(node.name.text, alias);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * Static text of a title; `${…}` parts and other non-literal pieces show as `…` and mark the title dynamic.
 * @param {ts.Expression} expr
 * @returns {{text: string; dynamic: boolean}}
 */
function titleOf(expr) {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return { text: expr.text, dynamic: false };
  if (ts.isTemplateExpression(expr)) {
    return {
      text: expr.head.text + expr.templateSpans.map((s) => `…${s.literal.text}`).join(''),
      dynamic: true,
    };
  }
  if (ts.isParenthesizedExpression(expr)) return titleOf(expr.expression);
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const [a, b] = [titleOf(expr.left), titleOf(expr.right)];
    return { text: a.text + b.text, dynamic: a.dynamic || b.dynamic };
  }
  return { text: '…', dynamic: true };
}

function isLiteral(expr) {
  return ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) || ts.isTemplateExpression(expr);
}

function isFunction(expr) {
  return ts.isArrowFunction(expr) || ts.isFunctionExpression(expr);
}

// node:test options object: `test(name, { skip: true }, fn)`; any value but a literal `false` switches it on.
function optionSet(options, key) {
  const prop = options?.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === key);
  if (!prop) return false;
  if (ts.isShorthandPropertyAssignment(prop)) return true;
  return ts.isPropertyAssignment(prop) && prop.initializer.kind !== ts.SyntaxKind.FalseKeyword;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}
