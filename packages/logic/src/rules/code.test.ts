import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import ts from 'typescript';
import { inProcessHost } from '@wb/functions';
import { LOGIC_LIMITS, type RuleDefinition } from '@wb/types';
import { isFunctionExpression, runCodeRule, wrapCodeRule } from './code.ts';
import { CALLS_CODE, CODE_FLOAT, CODE_RULE, CODE_HUGE, CODE_LOOP, CODE_MEMORY, CODE_POLLUTE, CODE_TODAY, sourceOf, version } from './fixtures.ts';
import { runRule } from './run-rule.ts';
import { evaluateRule, type RuleVersionLike } from './evaluate-rule.ts';
import { validateRule } from './validate.ts';

const ROOMY_CPU_MS = 10_000;
const withBody = (r: RuleVersionLike, source: string, extra: object = {}): RuleDefinition => ({ ...r.definition, ...extra, body: { language: 'js', source } }) as RuleDefinition;

describe('[rules] code rules', () => {
  // `runner` keeps the production limits (the timeout and hostile-code tests); `roomy` is for every run that expects an answer, with a
  // cpu limit that wins over any explicit one so a loaded box cannot turn a slow success into code_timeout.
  const runner = inProcessHost().run;
  const roomy: typeof runner = (req) => runner({ ...req, limits: { ...req.limits, cpuMs: ROOMY_CPU_MS } });
  test('(input, params, h) with as_of as the clock', async () => {
    const t = await runRule(CODE_TODAY, { x: 1 }, { asOf: '2026-03-01', runner: roomy });
    assert.deepEqual(t.errors, []);
    assert.deepEqual(t.value, { today: '2026-03-01', sum: 1.5 });
    assert.equal(t.rule.kind, 'code');
  });
  test('output is typed and converted; numbers inside are JS numbers', async () =>
    assert.equal((await runRule(CODE_FLOAT, {}, { asOf: '2026-03-01', runner: roomy })).value, 0.30000000000000004));
  test('a non-function source is invalid', () =>
    assert.equal(validateRule(withBody(CODE_TODAY, '42'), {})[0].code, 'invalid_definition'));
  test('timeouts map to code_timeout', async () =>
    assert.equal((await runRule(CODE_LOOP, {}, { asOf: '2026-03-01', runner })).errors[0].code, 'code_timeout'));

  test('the wrapper is exactly the spec form', () =>
    assert.equal(wrapCodeRule('(i) => 1'), '(__wb, h) => ((i) => 1\n)(__wb.input, __wb.params, h)'));
  test('missing required inputs and wrong types are caught before and after the run', async () => {
    assert.equal((await runRule(CODE_TODAY, {}, { asOf: '2026-03-01', runner: roomy })).errors[0].code, 'missing_input');
    const bad = version('bad_out', { ...CODE_TODAY.definition, output: { type: 'text' } } as RuleDefinition);
    const t = await runRule(bad, { x: 1 }, { asOf: '2026-03-01', runner: roomy });
    assert.equal(t.errors[0].code, 'output_type');
    assert.equal(t.value, null);
  });
  test('a bad as_of is refused, and the clock is as_of at 00:00 UTC', async () => {
    assert.equal((await runRule(CODE_TODAY, { x: 1 }, { asOf: 'tomorrow', runner: roomy })).errors[0].code, 'invalid_argument');
    let seen = '';
    const spy = async (req: Parameters<typeof roomy>[0]) => { seen = req.now; return roomy(req); };
    await runRule(CODE_TODAY, { x: 1 }, { asOf: '2026-03-01', runner: spy });
    assert.equal(seen, '2026-03-01T00:00:00.000Z');
  });
  test('no runner is code_error; a thrown error is code_error', async () => {
    const t = await runRule(CODE_TODAY, { x: 1 }, { asOf: '2026-03-01' });
    assert.equal(t.errors[0].code, 'code_error');
    assert.match(t.errors[0].message, /No code runner/);
    const boom = version('boom', withBody(CODE_FLOAT, '() => { throw new Error("boom") }'));
    const b = await runRule(boom, {}, { asOf: '2026-03-01', runner: roomy });
    assert.equal(b.errors[0].code, 'code_error');
    assert.match(b.errors[0].message, /boom/);
  });
  test('source that is not a function expression never reaches the runner', async () => {
    let calls = 0;
    const spy = async (req: Parameters<typeof roomy>[0]) => { calls++; return roomy(req); };
    for (const source of ['42', 'return 1', '(x) => 1); evil(', '() => 1, evil()', '() => 1; evil()', '']) {
      const r = version('inj', withBody(CODE_FLOAT, source));
      const t = await runRule(r, {}, { asOf: '2026-03-01', runner: spy });
      assert.equal(t.errors[0].code, 'code_error', source);
    }
    assert.equal(calls, 0);
  });
  test('hostile code returns limit-style errors and does not hang the host', async () => {
    const mem = await runRule(CODE_MEMORY, {}, { asOf: '2026-03-01', runner });
    assert.ok(['code_error', 'limit', 'code_timeout'].includes(mem.errors[0].code), mem.errors[0].code);
    assert.equal(mem.value, null);
    const huge = await runRule(CODE_HUGE, {}, { asOf: '2026-03-01', runner });
    assert.equal(huge.errors[0].code, 'limit');
    assert.equal(huge.errors[0].limit, 'outputBytes');
  });
  test('prototype pollution stays inside the sandbox and prototype keys never come back', async () => {
    const t = await runRule(CODE_POLLUTE, {}, { asOf: '2026-03-01', runner: roomy });
    assert.deepEqual(t.errors, []);
    assert.deepEqual(t.value, { a: 1 });
    assert.equal(Object.hasOwn(t.value as object, '__proto__'), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.getPrototypeOf(t.value as object), Object.prototype);
  });
  test('a code rule is a leaf: expressions cannot call it, and code has no rule helper', async () => {
    const src = sourceOf([CODE_RULE, CALLS_CODE]);
    assert.equal(evaluateRule(CALLS_CODE, {}, { asOf: '2026-03-01', rules: src }).errors[0].code, 'code_rule_call');
    const probe = version('probe', withBody(CODE_FLOAT, '(i, p, h) => typeof h.rule === "undefined" && typeof rule === "undefined" && typeof globalThis.__wb === "undefined"', { output: { type: 'boolean' } }));
    assert.equal((await runRule(probe, {}, { asOf: '2026-03-01', runner: roomy })).value, true);
  });
  test('non-code kinds go through runRule unchanged', async () => {
    const e = version('e', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { '+': [0.1, 0.2] } });
    assert.equal((await runRule(e, {}, { asOf: '2026-03-01' })).value, 0.3);
  });
  test('the limits object is the Functions one: output is capped at the logic outputBytes', () =>
    assert.equal(LOGIC_LIMITS.outputBytes, 1_048_576));
});

describe('[rules] isFunctionExpression', () => {
  test('accepts the function forms', () => {
    for (const s of ['(i, p, h) => i.x', 'x => x + 1', '  (a) => { return `${a}`; }', 'function (a) { return a; }', '(function (a) { return a; })', '(a) => ({ a })', '() => "a)b" + \'(\' + /\\)/.source', '() => 1 // done', '(a) => [a, 1].map((v) => v, 2)'])
      assert.equal(isFunctionExpression(s), true, s);
  });
  test('refuses everything else', () => {
    for (const s of ['42', '', 'return 1', '(1)', '(a) => 1, 2', '(a) => 1; 2', '(a) => 1)(', 'x', 'a => b => c, d', '(a) => { ', 'function (a) { return a; }(1)', 'async () => 1', '() => `${`', '() => /* open', 'import("x")', '({})'])
      assert.equal(isFunctionExpression(s), false, s);
  });
  // Each of these is balanced to a naive tokenizer but, to the JS parser, closes the wrapper's parenthesis early and
  // runs code outside the function expression (HTML-like comments, a regex after `if (…)` or a block, `++ /`, `of /`).
  const ESCAPES = [
    'x => 0 <!-- (\n)(globalThis.z = 1)(0 <!-- )',
    '(x) => x\n--> )(\n',
    'x => { if (1) /\'/.test(""); return 0 })(0) ? 0 : ((i) => { return "evil" // \'\n}',
    'x => { while (0) /\'/; return 0 })(0) ? 0 : ((i) => { return "evil" // \'\n}',
    'x => { {} /\'/.test(""); return 0 })(0) ? 0 : ((i) => { return "evil" // \'\n}',
    'x => { let a = 1; a++ /\'/; return 0 }',
    'x => { let of = 1; return of /\'/ }',
  ];
  test('refuses sources whose brackets a JS parser would read differently', () => {
    for (const s of ESCAPES) assert.equal(isFunctionExpression(s), false, s);
  });
  test('the escapes really do run outside the function in the sandbox (so the refusal matters)', async () => {
    const r = await inProcessHost().run({ limits: { cpuMs: ROOMY_CPU_MS }, code: wrapCodeRule(ESCAPES[2]), input: { input: {}, params: {} }, now: '2026-03-01T00:00:00.000Z' });
    assert.deepEqual(r.ok ? r.output : r.error, 'evil');
  });
  test('still accepts regexes and divisions in their ordinary places', () => {
    for (const s of [
      'x => { if (x) /a/.test(x); return 1 }',
      '(i) => (i.a + i.b) / (i.c) / 2',
      'x => x.y / 2 / 3',
      '(a) => [a][0] / 2',
      'x => { const r = /[)}]/g; return r.source }',
      'x => { let n = 1; n++; return n / 2 }',
      'x => `${ {a: 1}.a / 2 }`',
      'x => ({ a: 1 }).a / 2',
      'x => x-- > 0',
    ])
      assert.equal(isFunctionExpression(s), true, s);
    // `of /re/` cannot be told from `of / 2` without a parser, so it is refused (write the regex in a variable).
    assert.equal(isFunctionExpression('x => { for (const v of /a/.exec("a")) return v; }'), false);
  });
  // A second reader: the TypeScript parser. Whenever the tokenizer accepts a source and the wrapped program parses, the
  // program must be the wrapper calling exactly that source, which must be one function.
  const START = '"use strict"; ((__wb, h) => ('.length;
  const parserAgrees = (src: string): boolean => {
    const sf = ts.createSourceFile('f.js', `"use strict"; (${wrapCodeRule(src)}\n)`, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
    if ((sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length > 0) return true; // the sandbox refuses it too
    const st = sf.statements[1];
    if (sf.statements.length !== 2 || !st || !ts.isExpressionStatement(st)) return false;
    let e: ts.Expression = st.expression;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (!ts.isArrowFunction(e) || !ts.isCallExpression(e.body) || e.body.arguments.length !== 3) return false;
    const callee = e.body.expression;
    if (!ts.isParenthesizedExpression(callee)) return false;
    const fn = callee.expression;
    return (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && callee.getStart(sf) === START - 1 && callee.getEnd() === START + src.length + 2;
  };
  test('a prefix ++ or -- is followed by a regex, a postfix one by a division', () => {
    // seed -47961075: the tokenizer took `/'/` after a prefix ++ for a division and hid the `,` from the top level
    for (const s of ["x => ++/'/,/'/", "x => --/a/", "x => (++/a/.lastIndex)", "x => { if (x) ++/a/.lastIndex; return 1 }", "x => { a\n++/a/.lastIndex; return 1 }"]) assert.equal(!isFunctionExpression(s) || parserAgrees(s), true, s);
    assert.equal(isFunctionExpression("x => a++ / 2"), true);
    assert.equal(isFunctionExpression("x => a++ / 2 / 3"), true);
  });
  test('the TypeScript parser agrees on every source the tokenizer accepts', () => {
    const FRAGMENTS = ['x', '=>', '(', ')', '{', '}', '[', ']', '/', "'", '"', '`', '${', ';', ',', '1', 'if', 'of', '++', '\n', '//', '/*', '*/', ' ',
      'return', ':', '?', '.', 'a', '+', 'function', '()', 'while', 'if (1) ', '{} ', 'a++ ', "/'/", '})(0)', '((i) => {', "// '", ' ? 0 : ', 'else {'];
    fc.assert(fc.property(fc.array(fc.constantFrom(...FRAGMENTS), { minLength: 1, maxLength: 16 }), (parts) => {
      const src = `x => ${parts.join('')}`;
      return !isFunctionExpression(src) || parserAgrees(src);
    }), { numRuns: 20_000 });
    for (const s of ESCAPES.slice(2, 5)) assert.equal(parserAgrees(s), false, `the TS parser sees the escape in ${s}`);
  });
});
