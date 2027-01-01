// Mutant-killing tests for code.ts: the tokenizer behind isFunctionExpression, and runCodeRule's request, errors and trace.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { SandboxRequest, SandboxResult } from '@wb/functions';
import type { RuleDefinition } from '@wb/types';
import { isFunctionExpression, runCodeRule, wrapCodeRule, type CodeRunner } from './code.ts';
import { version } from './fixtures.ts';
import type { RuleVersionLike } from './evaluate-rule.ts';

const ok = (source: string) => assert.equal(isFunctionExpression(source), true, JSON.stringify(source));
const no = (source: string) => assert.equal(isFunctionExpression(source), false, JSON.stringify(source));

// `PREV /` is a regex when the tokenizer accepts `PREV /'/…` (the quote would otherwise open an unclosed string), and a
// division when it accepts `PREV / (1 / 2)` (a regex would swallow `/ (1 /` and leave an unmatched `)`).
// `close` closes whatever `prev` leaves open.
const isRegex = (prev: string, close = '') => isFunctionExpression(`x => { ${prev} /'/ ${close} }`);
const isDivision = (prev: string, close = '') => isFunctionExpression(`x => { ${prev} / (1 / 2) ${close} }`);
const regexAfter = (prev: string, close = '') => {
  assert.equal(isRegex(prev, close), true, `${prev} / starts a regex`);
  assert.equal(isDivision(prev, close), false, `${prev} / is not a division`);
};
const divisionAfter = (prev: string, close = '') => {
  assert.equal(isDivision(prev, close), true, `${prev} / divides`);
  assert.equal(isRegex(prev, close), false, `${prev} / is not a regex`);
};
const unknownAfter = (prev: string, close = '') => {
  assert.equal(isRegex(prev, close), false, `${prev} / is refused as a regex`);
  assert.equal(isDivision(prev, close), false, `${prev} / is refused as a division`);
};

describe('[rules] isFunctionExpression: not a string, empty, comments', () => {
  test('anything but a string is refused, even an array of characters that would tokenize', () => {
    no(['x', '=', '>', '1'] as unknown as string);
    no(1 as unknown as string);
    no(null as unknown as string);
    no(undefined as unknown as string);
    no({} as unknown as string);
  });
  test('no tokens is refused', () => {
    for (const s of ['', ' ', '\n\t', '// only a comment', '/* only */', '/* a */ // b']) no(s);
  });
  test('a line comment ends at \\n, \\r, U+2028 and U+2029 and nowhere else', () => {
    for (const eol of ['\n', '\r', ' ', ' ']) {
      no(`x => 1 // c${eol}, 2`);
      no(`x => 1 // c${eol}; 2`);
      ok(`x => 1 // c${eol}`);
    }
    ok('x => 1 // , ; ) ( the rest of the line');
    ok('x => 1 //');
    ok('x => // c\n1');
  });
  test('a block comment hides what it holds and closes at the first */ after its own opener', () => {
    ok('x => /* ) , ; ( */ 1');
    ok('x => 1 /* ; */');
    ok('x => 1 /**/');
    no('x => 1 /*/');
    no('x => 1 /* ');
    no('x => 1 /*');
    ok('x => 1 /*/ */');
  });
  test('HTML-like comments are refused, the near misses are not', () => {
    no('x => 1 <!-- 2');
    no('x => 1 <!--');
    no('x => 1\n--> 2');
    no('x => a-->0');
    ok('x => 1 <! 2');
    ok('x => 1 <!- 2');
    ok('x => a-- > 0');
    ok('x => a -- > 0');
    ok('x => a--');
    ok('x => 1 - -2');
    ok('x => 1 -> 2');
    ok('x => 1 - - > 2');
  });
});

describe('[rules] isFunctionExpression: strings, templates, brackets', () => {
  test('strings', () => {
    ok('x => "a"');
    ok("x => 'a'");
    ok('x => "\'"');
    ok("x => '\"'");
    ok('x => "a)b("');
    ok("x => '\\''");
    ok('x => "\\\\"');
    ok('x => "\\n"');
    ok('x => "a" + \'b\'');
    no('x => "a');
    no("x => 'a");
    no('x => "\\"');
    no('x => "\\');
    no('x => "a\nb"');
    no("x => 'a\nb'");
    no('x => "');
    no('x => "a\' + 1');
    ok('x => "a\rb"');
  });
  test('a string is a value, so a / after it divides', () => {
    divisionAfter('"a"');
    divisionAfter("'a'");
  });
  test('templates', () => {
    ok('x => `a`');
    ok('x => ``');
    ok('x => `)`');
    ok('x => `;,`');
    ok('x => `a$b`');
    ok('x => `a$`');
    ok('x => `${1}`');
    ok('x => `${x} and ${x}`');
    ok('x => `${`${1}`}`');
    ok('x => `${ {a: 1}.a }`');
    ok('x => `\\``');
    ok('x => `\\${`');
    ok('x => `\\\\`');
    ok('x => `${"`"}`');
    no('x => `');
    no('x => `a');
    no('x => `${1');
    no('x => `${1`');
    no('x => `${`');
    no('x => `${ ) }`');
    no('x => `${ ( }`');
    no('x => `${1)`');
    no('x => `${`${1}`');
    no('x => `\\`');
    no('x => `a` + `');
    no('x => `${1}` `${');
  });
  test('a comma or semicolon inside a template is not at the top level', () => {
    ok('x => `a, b; c`');
    ok('x => `${(1, 2)}`');
    no('x => `a`, 1');
    no('x => `a`; 1');
    no('x => `${1}`, 1');
  });
  test('brackets must pair', () => {
    ok('x => (1)');
    ok('x => [1]');
    ok('x => { return 1 }');
    ok('x => ({ a: [1, (2)] })');
    no('x => (1]');
    no('x => (1}');
    no('x => [1)');
    no('x => [1}');
    no('x => {1)');
    no('x => {1]');
    no('x => 1)');
    no('x => 1]');
    no('x => 1}');
    no('x => (1');
    no('x => [1');
    no('x => {1');
    no('x => ((1)');
    no('x => ({)');
  });
  test('a comma or semicolon ends the wrapper expression only at the top level', () => {
    ok('(a, b) => 1');
    ok('x => f(1, 2)');
    ok('x => [1, 2]');
    ok('x => ({ a: 1, b: 2 })');
    ok('x => { a; b }');
    ok('x => (1, 2)');
    no('x => 1, 2');
    no('x => 1; 2');
    no('x => (1), 2');
    no('x => [1], 2');
    no('x => {}, 2');
    no('x => ({}); 2');
    no('x => 1,');
    no('x => 1;');
    no(';');
    no(',');
  });
});

describe('[rules] isFunctionExpression: numbers, identifiers, arrows', () => {
  test('numbers are values', () => {
    divisionAfter('1');
    divisionAfter('1.5');
    divisionAfter('.5');
    divisionAfter('0x1F');
    divisionAfter('1e5');
    divisionAfter('1_000');
    ok('x => .5');
    ok('x => 1.5.toFixed(1)');
    ok('x => a.b');
    ok('x => a.\nb');
    ok('x => 5.');
  });
  test('identifiers may carry $, _, unicode and the zero width joiners; those are not keywords', () => {
    ok('$ => $');
    ok('_ => _');
    ok('é => é');
    ok('\\u0061 => 1');
    divisionAfter('a');
    divisionAfter('$a');
    divisionAfter('_a');
    divisionAfter('é');
    divisionAfter('a1');
    divisionAfter('a‌in');
    divisionAfter('a‍in');
    divisionAfter('in‌');
    divisionAfter('in‍');
    divisionAfter('a$in');
    divisionAfter('a_in');
    divisionAfter('a1in');
    divisionAfter('\\u0069n');
    divisionAfter('returns');
    divisionAfter('xreturn');
  });
  test('the arrow', () => {
    ok('x => 1');
    ok('x=>1');
    ok('(x)=>1');
    no('x = > 1');
    no('x => ');
    no('x =>');
    no('x');
    no('=> 1');
    no('(=> 1)');
    no('x = 1');
    no('x >= 1');
    no('x == 1');
  });
  test('the arrow body: a block must be the whole body, anything else is an expression', () => {
    ok('x => {}');
    ok('x => { }');
    ok('x => { a: 1 }');
    ok('(a, b) => { return a }');
    ok('x => ({})');
    ok('x => (1) + 2');
    ok('x => [1].length');
    ok('x => 1 + {}');
    ok('x => y => 1');
    ok('x => y => { return 1 }');
    ok('x => (y) => y');
    no('x => { } + 1');
    no('x => {}.a');
    no('x => {} ? 1 : 2');
    no('x => { return 1 }\n(2)');
    no('x => {} {}');
    no('(x) => {} (2)');
  });
});

describe('[rules] isFunctionExpression: function forms', () => {
  test('function expressions', () => {
    ok('function () {}');
    ok('function(){}');
    ok('function (a) { return a }');
    ok('function f(a) { return a }');
    ok('function f(a, b) { return a }');
    ok('function f(a = (1), { b } = {}) { return a }');
    ok('(function () {})');
    ok('(function f() {})');
    ok('((function () {}))');
    ok(' ( function () {} ) ');
  });
  test('function expressions of the wrong shape', () => {
    no('function () {}()');
    no('function () {} (1)');
    no('function () {}.call()');
    no('function () {} + 1');
    no('function () {} {}');
    no('function () ({})');
    no('function () []');
    no('function () => 1');
    no('function f {}');
    no('function f');
    no('function ');
    no('function');
    no('function f() ');
    no('function f()');
    no('function [1] {}');
    no('function f [1] {}');
    no('function {} {}');
    no('function f g () {}');
    no('function* g() {}');
    no('function f() {} g');
    no('(function () {})()');
    no('(function () {}) + 1');
    no('(function ())');
    no('function () { ');
    no('async function () {}');
  });
  test('parenthesized arrows and nesting', () => {
    ok('(x => 1)');
    ok('((x) => 1)');
    ok('(((x) => 1))');
    ok('((x => 1))');
    ok('(x => { return 1 })');
    no('(x => 1)(2)');
    no('(x => 1) + 1');
    no('(x => 1) (x => 2)');
    no('((x => 1)) + 1');
    no('()');
    no('(())');
    no('( )');
    no('(x)');
    no('((x))');
    no('(x, y)');
    no('(x)(y) => 1');
    no('(x) + 1');
    no('x + 1');
    no('x(1) => 1');
    no('async x => 1');
    no('a b => 1');
    no('1 => 1');
    no('"a" => 1');
    no('[x] => 1');
    no('{x} => 1');
    no('+x => 1');
  });
  test('other first tokens', () => {
    for (const s of ['{}', '{ }', '[]', '[x => 1]', '`x`', '"x"', '1', '/x/', '/a/g', '+', '!x', 'new x => 1', 'class {}', 'typeof x', 'void 0', '{} / 2', '({}) / 2', '-x => 1', '.5']) no(s);
  });
});

describe('[rules] isFunctionExpression: regular expression or division', () => {
  test('a regex at the start of the source is refused, not misread', () => {
    no('/a/');
    no('/a/g');
    no('/');
    no('/[/]/');
  });
  test('after a value, ), ] or ++ / -- the slash divides', () => {
    divisionAfter('/a/');
    divisionAfter('/a/g');
    divisionAfter('/a/in');
    divisionAfter('/a/‌in');
    divisionAfter('a[0]');
    divisionAfter('[1]');
    divisionAfter('a++');
    divisionAfter('a--');
    divisionAfter('f(1)');
    divisionAfter('(1)');
    divisionAfter('a.b(c)');
    divisionAfter('foo(a, b)');
    divisionAfter('1 + (1)');
    divisionAfter('iff(1)');
    divisionAfter('ifs(1)');
    divisionAfter('xif(1)');
    divisionAfter('if1(1)');
    divisionAfter('"if"(1)');
    divisionAfter('1(1)');
    divisionAfter('[](1)');
    divisionAfter('f(1)(2)');
  });
  test('after an operator, a bracket, a comma or a semicolon a regex starts', () => {
    for (const prev of ['+', '-', '*', '%', '=', '==', '!', '?', ':', '<', '>', '&&', '||', '&', '|', '^', '~', '.', '...', ',', ';', '=>']) regexAfter(prev);
    regexAfter('(', ')');
    regexAfter('(1,', ')');
    regexAfter('f(', ')');
    regexAfter('[', ']');
    regexAfter('[1,', ']');
    regexAfter('{', '}');
    regexAfter('a = ');
    regexAfter('a, ');
    regexAfter('a; ');
    assert.equal(isFunctionExpression('x => `${/\'/.test("")}`'), true);
    assert.equal(isFunctionExpression('x => `${/}/.test("")}`'), true);
    assert.equal(isFunctionExpression('x => `${ 1 / (1 / 2) }`'), true);
  });
  test('after a regex-introducing keyword a regex starts', () => {
    for (const w of ['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield']) regexAfter(w);
  });
  test('after a word that is a keyword here and an identifier there, the source is refused', () => {
    for (const w of ['of', 'await', 'let', 'async', 'get', 'set', 'static']) unknownAfter(w);
  });
  test('after an ordinary identifier the slash divides, whatever it is called', () => {
    for (const w of ['x', 'if', 'while', 'for', 'with', 'catch', 'switch', 'try', 'finally', 'function', 'ofx', 'xof', 'Return', 'RETURN', 'returns', 'typeofx', 'ins', 'neww', 'doo', 'elsee', 'yields', 'delet', 'voids', 'thro', 'cases'])
      divisionAfter(w);
  });
  test('after ) a regex starts only when the parenthesis closes the head of if, while, for or with', () => {
    for (const head of ['if', 'while', 'for', 'with']) {
      regexAfter(`${head} (1)`);
      regexAfter(`${head}(1)`);
      regexAfter(`${head} (a, b)`);
    }
    regexAfter('if (f(1))');
    regexAfter('while ((1))');
    regexAfter('if (a) if (b)');
    divisionAfter('catch (1)');
    divisionAfter('switch (1)');
  });
});


describe('[rules] isFunctionExpression: } followed by a slash', () => {
  const kind = (open: string, close = '') => (isRegex(`${open}{}`, close) ? 'regex' : isDivision(`${open}{}`, close) ? 'division' : 'refused');
  test('block contexts take a regex', () => {
    for (const open of ['y => ', '; ', '{} ', 'else ', 'do ', 'try ', 'finally ', 'if (1) ', 'while (1) ', 'for (1) ', 'with (1) ', 'catch (e) ', 'switch (1) ', 'if (f(1)) ', 'for (;;) ', 'if (a) if (b) '])
      assert.equal(kind(open), 'regex', open);
    assert.equal(kind('{ ', '}'), 'regex');
    assert.equal(kind('{ a; ', '}'), 'regex');
  });
  test('object literal contexts take a division', () => {
    for (const open of ['return ', 'typeof ', 'instanceof ', 'in ', 'new ', 'delete ', 'void ', 'throw ', 'case ', 'yield ', '-', '!', '1 + ', '1 = ', '1 && ', 'a ? ', '[1] ', '1 ', '"s" '])
      assert.equal(kind(open), 'division', open);
    assert.equal(kind('(', ')'), 'division');
    assert.equal(kind('[', ']'), 'division');
    assert.equal(kind('f(1, ', ')'), 'division');
    assert.equal(kind('a ? 1 : (', ')'), 'division');
    assert.equal(kind('1 ; (', ')'), 'division');
    assert.equal(isFunctionExpression('x => `${ {} / (1 / 2) }`'), true);
    assert.equal(isFunctionExpression('x => `${ {} /\'/ }`'), false);
  });
  test('contexts that could be a block or an object literal are refused', () => {
    for (const open of ['a ', 'a.b ', 'f(1) ', 'f (1) ', '(1) ', 'a: ', 'l: ', 'case 1: ', 'iff (1) ', 'if (1) f (2) ', 'of ', 'await ', 'let ', 'async ', 'get ', 'set ', 'static ', 'x => (1) ', 'function () ', 'class '])
      assert.equal(kind(open), 'refused', open);
    assert.equal(kind('{ a: ', '}'), 'refused');
    assert.equal(kind('x => ({ a: ', '})'), 'refused');
  });
  test('a } that opens the source cannot be classified: refused, not a crash', () => {
    no('{} / 2');
    no('{} /\'/');
    no('{ a } / 2');
    no('{}');
  });
  test('the } of a ${ in a template is not a block', () => {
    ok('x => `${1}` / (1 / 2)');
    no('x => `${1}` /\'/');
  });
});

describe('[rules] isFunctionExpression: regex literals', () => {
  test('a regex hides what it holds', () => {
    ok('x => /)/.test(x)');
    ok('x => /(/.test(x)');
    ok('x => /;,/.test(x)');
    ok('x => /\'/.test(x)');
    ok('x => /"/.test(x)');
    ok('x => /`/.test(x)');
    ok('x => /\\//.test(x)');
    ok('x => /[/]/.test(x)');
    ok('x => /[/)]/.test(x)');
    ok('x => /[\\]/)]/.test(x)');
    ok('x => /[a]/.test(x)');
    ok('x => /[a][b]/.test(x)');
    ok('x => /[]/.test(x)');
    ok('x => /[a]b/g.test(x)');
    ok('x => /a/gi.test(x)');
    ok('x => /a/‌.test(x)');
    ok('x => /a/$._.test(x)');
    ok('x => /\\[/.test(x)');
    ok('x => /\\[)/.test(x)');
    ok('x => /[\\\\]/.test(x)');
    ok('x => /[//]/.test(x)');
    ok('x => /a/ + /b/');
    ok('x => ((/a/))');
  });
  test('an unterminated regex, or one with a line break, is refused', () => {
    no('x => /abc');
    no('x => /abc\n/');
    no('x => /a\nb/');
    no('x => /');
    no('x => /[/');
    no('x => /[/\n]/');
    no('x => /\\');
    no('x => /a\\');
    no('x => /a/ )');
    no('x => /[a/');
  });
  test('the flags of a regex are part of it', () => {
    divisionAfter('/a/in');
    divisionAfter('/a/gimsuy');
    divisionAfter('/a/‍');
    divisionAfter('/a/$');
    divisionAfter('/a/_');
    divisionAfter('/a/é');
  });
});

// ---- runCodeRule ----------------------------------------------------------------------------------------------------

const ASOF = '2026-03-01';
const NOW = '2026-03-01T00:00:00.000Z';
const OKAY = (output: unknown): SandboxResult => ({ ok: true, output, durationMs: 1 });
const FAIL = (code: string, message: string): SandboxResult => ({ ok: false, error: { code: code as never, message }, durationMs: 1 });

/** A runner that records every request and answers with `reply`. */
const spyRunner = (reply: SandboxResult | ((req: SandboxRequest) => SandboxResult | Promise<SandboxResult>)) => {
  const seen: SandboxRequest[] = [];
  const run: CodeRunner = async (req) => {
    seen.push(req);
    return typeof reply === 'function' ? reply(req) : reply;
  };
  return { run, seen };
};

const rv = (source: string, extra: object = {}): RuleVersionLike =>
  version('c', { kind: 'code', inputs: {}, params: {}, output: { type: 'number' }, tests: [], ...extra, body: { language: 'js', source } } as RuleDefinition, 3);

describe('[rules] runCodeRule: the request', () => {
  test('exactly the wrapped code, the bound inputs plus as_of, the params and the clock', async () => {
    const r = rv('(input, params) => input.x + params.half', {
      inputs: { x: { type: 'number', required: true } },
      params: { half: { type: 'number', value: 0.5 } },
    } as never);
    const { run, seen } = spyRunner(OKAY(7));
    const t = await runCodeRule(r, { x: 1.25 }, { asOf: ASOF, runner: run });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], {
      code: '(__wb, h) => ((input, params) => input.x + params.half\n)(__wb.input, __wb.params, h)',
      input: { input: { x: 1.25, as_of: ASOF }, params: { half: 0.5 } },
      now: NOW,
    });
    assert.deepEqual(Object.keys(seen[0]).sort(), ['code', 'input', 'now']);
    assert.deepEqual(Object.keys(seen[0].input as object).sort(), ['input', 'params']);
    assert.equal(seen[0].code, wrapCodeRule(r.definition.kind === 'code' ? r.definition.body.source : ''));
    assert.deepEqual(t.errors, []);
    assert.equal(t.value, 7);
  });
  test('as_of is the evaluation date even when an input has that name, and the date at 00:00 UTC is the clock', async () => {
    const r = rv('(input) => 1', { inputs: { as_of: { type: 'text', required: false }, x: { type: 'number', required: false } } } as never);
    const { run, seen } = spyRunner(OKAY(1));
    await runCodeRule(r, { as_of: 'mine', x: 2 }, { asOf: '2027-12-31', runner: run });
    assert.deepEqual(seen[0].input, { input: { as_of: '2027-12-31', x: 2 }, params: {} });
    assert.equal(seen[0].now, '2027-12-31T00:00:00.000Z');
  });
  test('a rule without params sends an empty params record; a param without a value is null', async () => {
    const bare = { ...rv('() => 1').definition } as Record<string, unknown>;
    delete bare.params;
    const a = spyRunner(OKAY(1));
    const ta = await runCodeRule(version('c', bare as unknown as RuleDefinition), {}, { asOf: ASOF, runner: a.run });
    assert.deepEqual(ta.errors, []);
    assert.deepEqual(a.seen[0].input, { input: { as_of: ASOF }, params: {} });
    const b = spyRunner(OKAY(1));
    await runCodeRule(rv('() => 1', { params: { p: { type: 'number' }, q: { type: 'text', value: 'v' }, z: null } } as never), {}, { asOf: ASOF, runner: b.run });
    assert.deepEqual(b.seen[0].input, { input: { as_of: ASOF }, params: { p: null, q: 'v', z: null } });
  });
  test('the same params and inputs are sent as plain JSON numbers, lists and records', async () => {
    const r = rv('() => 1', {
      inputs: { n: { type: 'number', required: true }, l: { type: { list: 'number' }, required: true }, o: { type: { record: { a: 'number', b: 'text' } }, required: true } },
      params: { rate: { type: 'number', value: 0.1 } },
    } as never);
    const { run, seen } = spyRunner(OKAY(1));
    await runCodeRule(r, { n: 0.1, l: [1, 2.5], o: { a: 3 } }, { asOf: ASOF, runner: run });
    assert.deepEqual(seen[0].input, { input: { n: 0.1, l: [1, 2.5], o: { a: 3, b: null }, as_of: ASOF }, params: { rate: 0.1 } });
  });
});

describe('[rules] runCodeRule: the trace', () => {
  test('its identity, date, input and an empty node list', async () => {
    const { run } = spyRunner(OKAY(4));
    const input = { x: 1 };
    const t = await runCodeRule(rv('() => 4', { inputs: { x: { type: 'number', required: true } } } as never), input, { asOf: ASOF, runner: run });
    assert.deepEqual(t, { rule: { key: 'c', versionNo: 3, kind: 'code' }, asOf: ASOF, input: { x: 1 }, value: 4, errors: [], nodes: [], calls: [] });
    assert.equal(t.input, input);
  });
  test('with tracing on the input is copied as plain data', async () => {
    const { run } = spyRunner(OKAY(4));
    const input = { x: 1, list: [1, 2] };
    const t = await runCodeRule(rv('() => 4', { inputs: { x: { type: 'number', required: true } } } as never), input, { asOf: ASOF, runner: run, trace: true });
    assert.deepEqual(t.input, { x: 1, list: [1, 2] });
    assert.notEqual(t.input, input);
    assert.equal(t.value, 4);
    assert.deepEqual(t.errors, []);
  });
  test('on an error the value is null and the trace names the rule', async () => {
    const { run } = spyRunner(FAIL('function_error', 'boom'));
    const t = await runCodeRule(rv('() => 4'), {}, { asOf: ASOF, runner: run });
    assert.equal(t.value, null);
    assert.deepEqual(t.rule, { key: 'c', versionNo: 3, kind: 'code' });
    assert.equal(t.asOf, ASOF);
    assert.equal(t.errors.length, 1);
  });
});

describe('[rules] runCodeRule: refusals before the run', () => {
  const never = () => {
    throw new Error('the runner must not be called');
  };
  const only = (t: { errors: unknown[] }, expected: unknown) => assert.deepEqual(t.errors, [expected]);
  test('a bad evaluation date', async () => {
    const t = await runCodeRule(rv('() => 1'), {}, { asOf: 'tomorrow', runner: never as never });
    only(t, { code: 'invalid_argument', message: '"tomorrow" is not a date (YYYY-MM-DD).', path: '' });
    assert.equal(t.value, null);
    const u = await runCodeRule(rv('() => 1'), {}, { asOf: '2026-02-30', runner: never as never });
    only(u, { code: 'invalid_argument', message: '"2026-02-30" is not a date (YYYY-MM-DD).', path: '' });
    const v = await runCodeRule(rv('() => 1'), {}, { asOf: '' as string, runner: never as never });
    only(v, { code: 'invalid_argument', message: '"" is not a date (YYYY-MM-DD).', path: '' });
    const w = await runCodeRule(rv('() => 1'), {}, { asOf: 20260301 as unknown as string, runner: never as never });
    only(w, { code: 'invalid_argument', message: '"20260301" is not a date (YYYY-MM-DD).', path: '' });
  });
  test('a bad date wins over everything else', async () => {
    const e = version('e', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: 1 } as unknown as RuleDefinition);
    const t = await runCodeRule(e, {}, { asOf: 'x' });
    assert.equal(t.errors[0].message, '"x" is not a date (YYYY-MM-DD).');
    const u = await runCodeRule(rv('42'), {}, { asOf: 'x' });
    assert.equal(u.errors[0].message, '"x" is not a date (YYYY-MM-DD).');
  });
  test('a rule that is not a code rule', async () => {
    const e = version('e', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: 1 } as unknown as RuleDefinition);
    const t = await runCodeRule(e, {}, { asOf: ASOF, runner: never as never });
    only(t, { code: 'invalid_argument', message: 'runCodeRule runs code rules only.', path: '' });
    assert.equal(t.rule.kind, 'expression');
    assert.equal(t.value, null);
  });
  test('a source that is not a function expression names /body/source and never runs', async () => {
    for (const source of ['42', '', 'x', '() => 1; 2', '() => 1, 2', '(x) => 1)(', '() => {']) {
      const t = await runCodeRule(rv(source), {}, { asOf: ASOF, runner: never as never });
      only(t, { code: 'code_error', message: 'The source is not a function expression, such as (input, params, h) => output.', path: '/body/source' });
    }
  });
  test('a bad source is reported before a missing runner', async () => {
    const t = await runCodeRule(rv('42'), {}, { asOf: ASOF });
    only(t, { code: 'code_error', message: 'The source is not a function expression, such as (input, params, h) => output.', path: '/body/source' });
  });
  test('no runner', async () => {
    const t = await runCodeRule(rv('() => 1'), {}, { asOf: ASOF });
    only(t, { code: 'code_error', message: 'No code runner is available to run this code rule.', path: '' });
    assert.equal(t.value, null);
  });
  test('inputs that do not bind stop the run before the runner', async () => {
    const r = rv('() => 1', { inputs: { x: { type: 'number', required: true } } } as never);
    const t = await runCodeRule(r, {}, { asOf: ASOF, runner: never as never });
    assert.equal(t.errors.length, 1);
    assert.equal(t.errors[0].code, 'missing_input');
    assert.equal(t.value, null);
    const u = await runCodeRule(r, { x: 'a' }, { asOf: ASOF, runner: never as never });
    assert.equal(u.errors[0].code, 'type_mismatch');
    assert.equal(u.value, null);
  });
});

describe('[rules] runCodeRule: when the runner fails', () => {
  const rule = () => rv('() => 1');
  test('a runner that throws an Error reports its message', async () => {
    const { run } = spyRunner(() => {
      throw new Error('the worker died');
    });
    const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run });
    assert.deepEqual(t.errors, [{ code: 'code_error', message: 'the worker died', path: '' }]);
    assert.equal(t.value, null);
  });
  test('a runner that rejects with something else gets a generic message', async () => {
    for (const thrown of ['text', 42, null, undefined, { message: 'not an Error' }]) {
      const run: CodeRunner = () => Promise.reject(thrown);
      const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run });
      assert.deepEqual(t.errors, [{ code: 'code_error', message: 'The code runner failed.', path: '' }], String(thrown));
    }
  });
  test('a timeout is code_timeout with the sandbox message', async () => {
    const { run } = spyRunner(FAIL('function_timeout', 'Function exceeded the cpu limit of 50 ms'));
    const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run });
    assert.deepEqual(t.errors, [{ code: 'code_timeout', message: 'Function exceeded the cpu limit of 50 ms', path: '' }]);
    assert.equal(t.value, null);
  });
  test('a timeout stays a timeout even when the message looks like an oversized output', async () => {
    const { run } = spyRunner(FAIL('function_timeout', 'Output is larger than 9 bytes'));
    const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run });
    assert.deepEqual(t.errors, [{ code: 'code_timeout', message: 'Output is larger than 9 bytes', path: '' }]);
  });
  test('an oversized output is a limit error on outputBytes, worded with the sandbox message', async () => {
    const { run } = spyRunner(FAIL('function_error', 'Output is larger than 1000 bytes'));
    const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run });
    assert.equal(t.errors.length, 1);
    assert.deepEqual(t.errors[0], {
      code: 'limit',
      message: 'The result is larger than 1,048,576 bytes (outputBytes). Output is larger than 1000 bytes.',
      path: '',
      limit: 'outputBytes',
    });
    assert.equal(t.value, null);
  });
  test('the outputBytes in the message is the standard limit even when the run has another', async () => {
    const { run } = spyRunner(FAIL('function_error', 'Output is larger than 5 bytes'));
    const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run, limits: { outputBytes: 10 } });
    assert.equal(t.errors[0].message, 'The result is larger than 1,048,576 bytes (outputBytes). Output is larger than 5 bytes.');
  });
  test('the oversized-output pattern is anchored at the start of the message and is case sensitive', async () => {
    for (const message of ['An Output is larger than 5 bytes', ' Output is larger than 5 bytes', 'output is larger than 5 bytes', 'Output is larger', 'Output is large than 5 bytes']) {
      const { run } = spyRunner(FAIL('function_error', message));
      const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run });
      assert.deepEqual(t.errors, [{ code: 'code_error', message, path: '' }], message);
    }
  });
  test('any other sandbox error is code_error with its message', async () => {
    for (const code of ['function_error', 'function_syntax', 'function_type_mismatch', 'function_memory', 'other']) {
      const { run } = spyRunner(FAIL(code, `it said ${code}`));
      const t = await runCodeRule(rule(), {}, { asOf: ASOF, runner: run });
      assert.deepEqual(t.errors, [{ code: 'code_error', message: `it said ${code}`, path: '' }], code);
      assert.equal(t.value, null);
    }
  });
});

describe('[rules] runCodeRule: the output', () => {
  const run1 = async (type: unknown, output: unknown, opts: object = {}) => {
    const { run } = spyRunner(OKAY(output));
    return runCodeRule(rv('() => 1', { output: { type } } as never), {}, { asOf: ASOF, runner: run, ...opts });
  };
  test('a value of the declared type comes back as plain data', async () => {
    assert.equal((await run1('number', 1.5)).value, 1.5);
    assert.equal((await run1('number', 0)).value, 0);
    assert.equal((await run1('text', 'abc')).value, 'abc');
    assert.equal((await run1('boolean', false)).value, false);
    assert.equal((await run1('date', '2026-03-01')).value, '2026-03-01');
    assert.deepEqual((await run1({ list: 'number' }, [1, 2])).value, [1, 2]);
    assert.deepEqual((await run1({ record: { a: 'number', b: 'text' } }, { a: 1, b: 'x', c: 3 })).value, { a: 1, b: 'x' });
    const t = await run1('number', 1.5);
    assert.deepEqual(t.errors, []);
  });
  test('a value of the wrong type is output_type with the coercion message, and no value', async () => {
    const cases: [unknown, unknown, string][] = [
      ['number', 'a', 'Expected a number, got string.'],
      ['number', true, 'Expected a number, got boolean.'],
      ['number', {}, 'Expected a number, got a record.'],
      ['number', [1], 'Expected a number, got a list.'],
      ['currency', 'a', 'Expected a currency, got string.'],
      ['text', 1, 'Expected a text, got number.'],
      ['boolean', 'true', 'Expected a boolean, got string.'],
      ['date', 'x', '"x" is not a date (YYYY-MM-DD)'],
      ['date', 5, 'Expected a date, got number.'],
      [{ list: 'number' }, 'a', 'Expected a list, got string.'],
      [{ record: { a: 'number' } }, [1], 'Expected a record, got a list.'],
    ];
    for (const [type, output, message] of cases) {
      const t = await run1(type, output);
      assert.equal(t.errors.length, 1, JSON.stringify([type, output]));
      assert.equal(t.errors[0].code, 'output_type', JSON.stringify([type, output]));
      assert.equal(t.errors[0].path, '', JSON.stringify([type, output]));
      assert.ok(t.errors[0].message.startsWith(message), `${t.errors[0].message} vs ${message}`);
      assert.equal(t.value, null);
    }
    assert.deepEqual((await run1('number', 'a')).errors, [{ code: 'output_type', message: 'Expected a number, got string.', path: '' }]);
  });
  test('an answer of nothing is output_type for every type but text', async () => {
    for (const out of [null, undefined]) {
      const t = await run1('number', out);
      assert.deepEqual(t.errors, [{ code: 'output_type', message: 'Expected a number, got nothing.', path: '' }]);
      assert.equal(t.value, null);
      const b = await run1('boolean', out);
      assert.deepEqual(b.errors, [{ code: 'output_type', message: 'Expected a boolean, got nothing.', path: '' }]);
      const x = await run1('text', out);
      assert.deepEqual(x.errors, []);
      assert.equal(x.value, null);
    }
  });
  test('a missing record field is null and checked against its type', async () => {
    const t = await run1({ record: { a: 'number' } }, {});
    assert.deepEqual(t.errors, [{ code: 'output_type', message: 'Expected a number at /a, got nothing.', path: '' }]);
    assert.equal(t.value, null);
    const u = await run1({ list: 'number' }, [1, null]);
    assert.deepEqual(u.errors, [{ code: 'output_type', message: 'Expected a number at /1, got nothing.', path: '' }]);
  });
  test('a number the runner cannot represent exactly is rejected with the coercion message', async () => {
    const t = await run1('number', Number.POSITIVE_INFINITY);
    assert.equal(t.errors.length, 1);
    assert.equal(t.errors[0].code, 'output_type');
    assert.ok(t.errors[0].message.startsWith('Expected a number: '), t.errors[0].message);
    assert.equal(t.value, null);
  });
  test('a limit hit while reading the output keeps its code and its limit', async () => {
    const text = await run1('text', 'abcd', { limits: { textBytes: 3 } });
    assert.deepEqual(text.errors, [{ code: 'limit', message: 'A text is longer than 3 bytes (textBytes).', path: '', limit: 'textBytes' }]);
    assert.equal(text.value, null);
    const list = await run1({ list: 'number' }, [1, 2, 3], { limits: { listItems: 2 } });
    assert.deepEqual(list.errors, [{ code: 'limit', message: 'A list has more than 2 items (listItems).', path: '', limit: 'listItems' }]);
    assert.equal(list.value, null);
  });
  test('a result over the output limit is a limit error with no value', async () => {
    const t = await run1('text', 'abcdefghij', { limits: { outputBytes: 5 } });
    assert.deepEqual(t.errors, [{ code: 'limit', message: 'The result is larger than 5 bytes (outputBytes).', path: '', limit: 'outputBytes' }]);
    assert.equal(t.value, null);
    const ok = await run1('text', 'abcde', { limits: { outputBytes: 7 } });
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.value, 'abcde');
  });
});
