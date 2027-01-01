// Track R: exact assertions for the text form: parse errors (message, offset, line, column), precedence and
// associativity, and the printer's exact sentences, with round trips.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseExpr } from './parse.ts';
import { printExpr } from './print.ts';
import { ALIAS_TARGETS, BARE_PATH, CALL_ALIASES, IDENTIFIER, KEYWORDS, isOperator } from './names.ts';

const P = (text: string, scope?: { params?: string[] }): unknown => {
  const r = parseExpr(text, scope);
  if (!r.ok) throw new Error(`${text}: ${r.error.message} at ${r.error.offset}`);
  return r.expr;
};
const E = (text: string, scope?: { params?: string[] }) => {
  const r = parseExpr(text, scope);
  if (r.ok) assert.fail(`expected "${text}" not to parse, got ${JSON.stringify(r.expr)}`);
  return r.error;
};
const a = { var: 'a' }, b = { var: 'b' }, c = { var: 'c' }, d = { var: 'd' };

describe('[rules] text: parse errors carry exact message, offset, line and column', () => {
  const cases: [string, string, number][] = [
    ['', 'Expected an expression but the text ended.', 0],
    ['a +', 'Expected an expression but the text ended.', 3],
    ['a and', 'Expected an expression but the text ended.', 5],
    ['not', 'Expected an expression but the text ended.', 3],
    ['(', 'Expected an expression but the text ended.', 1],
    [')', 'Unexpected ")"; expected an expression.', 0],
    ['a + )', 'Unexpected ")"; expected an expression.', 4],
    ['* 2', 'Unexpected "*"; expected an expression.', 0],
    ['[1,]', 'Unexpected "]"; expected an expression.', 3],
    ['max(1,)', 'Unexpected ")"; expected an expression.', 6],
    [',', 'Unexpected ","; expected an expression.', 0],
    [':', 'Unexpected ":"; expected an expression.', 0],
    ['a b', 'Unexpected "b" after the expression.', 2],
    ['a )', 'Unexpected ")" after the expression.', 2],
    ['1 2', 'Unexpected "2" after the expression.', 2],
    ['"a" "b"', 'Unexpected ""b"" after the expression.', 4],
    ['(a', 'Expected ")" but found the end of the text.', 2],
    ['(a b)', 'Expected ")" but found "b".', 3],
    ['[1 2]', 'Expected "]" but found "2".', 3],
    ['[1', 'Expected "]" but found the end of the text.', 2],
    ['max(1 2)', 'Expected ")" but found "2".', 6],
    ['max(1', 'Expected ")" but found the end of the text.', 5],
    ['{a 1}', 'Expected ":" but found "1".', 3],
    ['{a:1 b:2}', 'Expected "}" but found "b".', 5],
    ['{a:1', 'Expected "}" but found the end of the text.', 4],
    ['{1: 2}', 'Expected a field name but found "1".', 1],
    ['{a.b: 1}', 'Expected a field name but found "a.b".', 1],
    ['{', 'Expected a field name but found the end of the text.', 1],
    ['{"a": 1, }', 'Expected a field name but found "}".', 9],
    ['{(a): 1}', 'Expected a field name but found "(".', 1],
    ['and', 'Unexpected "and"; expected an expression.', 0],
    ['or', 'Unexpected "or"; expected an expression.', 0],
    ['in', 'Unexpected "in"; expected an expression.', 0],
    ['a + in', 'Unexpected "in"; expected an expression.', 4],
    ['1 + not a', '"not" cannot start here; put it before a whole condition.', 4],
    ['a == not b', '"not" cannot start here; put it before a whole condition.', 5],
    ['foo(1)', 'Unknown function "foo".', 0],
    ['x + foo(1)', 'Unknown function "foo".', 4],
    ['a.b(1)', 'Unknown function "a.b".', 0],
    ['a (1)', 'Unknown function "a".', 0],
    ['a < b <= c', 'Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', 6],
    ['a == b == c', 'Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', 7],
    ['a < b > c', 'Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', 6],
    ['a > b > c', 'Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', 6],
    ['a <= b < c', 'Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', 7],
    ['a in b in c', 'Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', 7],
    ['a < b < c == d', 'Comparisons cannot be chained (only "a < b < c" and "a <= b <= c" can).', 10],
    ['"abc', 'Unterminated text.', 0],
    ['a + "abc', 'Unterminated text.', 4],
    ['"abc\\', 'Unterminated text.', 0],
    ['"a\\"', 'Unterminated text.', 0],
    ['"', 'Unterminated text.', 0],
    ['"\\x"', 'Invalid text or escape.', 0],
    ['a + "\\q"', 'Invalid text or escape.', 4],
    ['"a\nb"', 'Invalid text or escape.', 0],
    ['"\\u12"', 'Invalid text or escape.', 0],
    ['1a', 'A number cannot run into a name.', 1],
    ['12abc', 'A number cannot run into a name.', 2],
    ['1.5e3x', 'A number cannot run into a name.', 5],
    ['1_', 'A number cannot run into a name.', 1],
    ['a + 2x', 'A number cannot run into a name.', 5],
    ['1e', 'A number cannot run into a name.', 1],
    ['1E', 'A number cannot run into a name.', 1],
    ['1.', 'Unexpected character ".".', 1],
    ['.5', 'Unexpected character ".".', 0],
    ['a..b', 'Unexpected character ".".', 1],
    ['a.', 'Unexpected character ".".', 1],
    ['a # b', 'Unexpected character "#".', 2],
    ['$.a', 'Unexpected character "$".', 0],
    ['a = b', 'Unexpected character "=".', 2],
    ['!a', 'Unexpected character "!".', 0],
    ['a ! b', 'Unexpected character "!".', 2],
    ['a + b', 'Unexpected character " ".', 1],
    ['1é', 'Unexpected character "é".', 1],
    ['a & b', 'Unexpected character "&".', 2],
    ['a ^ b', 'Unexpected character "^".', 2],
    ['\'a\'', 'Unexpected character "\'".', 0],
    ['a;', 'Unexpected character ";".', 1],
  ];
  for (const [text, message, offset] of cases) {
    test(`${JSON.stringify(text)}`, () => {
      const e = E(text);
      assert.equal(e.message, message);
      assert.equal(e.offset, offset);
      assert.deepEqual(Object.keys(e).sort(), ['column', 'line', 'message', 'offset']);
    });
  }
  test('failed result has ok false and no expr', () => {
    const r = parseExpr('a +');
    assert.deepEqual(r, { ok: false, error: { message: 'Expected an expression but the text ended.', offset: 3, line: 1, column: 4 } });
  });
  test('line and column are 1-based and count from the last newline', () => {
    assert.deepEqual(E('#'), { message: 'Unexpected character "#".', offset: 0, line: 1, column: 1 });
    assert.deepEqual(E('a #'), { message: 'Unexpected character "#".', offset: 2, line: 1, column: 3 });
    assert.deepEqual(E('\n#'), { message: 'Unexpected character "#".', offset: 1, line: 2, column: 1 });
    assert.deepEqual(E('\n\n#'), { message: 'Unexpected character "#".', offset: 2, line: 3, column: 1 });
    assert.deepEqual(E('a +\n  # b'), { message: 'Unexpected character "#".', offset: 6, line: 2, column: 3 });
    assert.deepEqual(E('a +\n\n  )'), { message: 'Unexpected ")"; expected an expression.', offset: 7, line: 3, column: 3 });
    assert.deepEqual(E('a\r\n+\r\n#'), { message: 'Unexpected character "#".', offset: 6, line: 3, column: 1 });
    assert.deepEqual(E('a +\n'), { message: 'Expected an expression but the text ended.', offset: 4, line: 2, column: 1 });
    assert.deepEqual(E('a +\nb c'), { message: 'Unexpected "c" after the expression.', offset: 6, line: 2, column: 3 });
  });
  test('whitespace between tokens: space, tab, newline, carriage return', () => {
    assert.deepEqual(P(' a\t+\r\n b '), { '+': [a, b] });
    assert.deepEqual(P('\n\n1\n'), 1);
  });
  test('a nesting too deep for the parser is reported at the start', () => {
    assert.deepEqual(E('('.repeat(50_000) + '1' + ')'.repeat(50_000)), { message: 'The text is nested too deeply.', offset: 0, line: 1, column: 1 });
    assert.deepEqual(E('['.repeat(50_000)), { message: 'The text is nested too deeply.', offset: 0, line: 1, column: 1 });
  });
  test('a failure that is not a parse failure is not swallowed', () => {
    assert.throws(() => parseExpr('a', { params: 5 as unknown as string[] }), TypeError);
  });
});

describe('[rules] text: numbers', () => {
  test('forms that read back exactly', () => {
    assert.ok(Object.is(P('0'), 0));
    assert.equal(P('007'), 7);
    assert.equal(P('1.50'), 1.5);
    assert.equal(P('1e2'), 100);
    assert.equal(P('1E2'), 100);
    assert.equal(P('1e+2'), 100);
    assert.equal(P('1e-2'), 0.01);
    assert.equal(P('1.5E-3'), 0.0015);
    assert.equal(P('123456789012345'), 123456789012345);
    assert.ok(Object.is(P('-0'), -0));
    assert.ok(Object.is(P('- 0'), -0));
    assert.equal(P('- 5'), -5);
    assert.equal(P('-1.5e1'), -15);
  });
  test('minus before a number is the negative number; before anything else it is negation', () => {
    assert.deepEqual(P('-5'), -5);
    assert.deepEqual(P('-(5)'), { '-': [5] });
    assert.deepEqual(P('--5'), { '-': [-5] });
    assert.deepEqual(P('- -5'), { '-': [-5] });
    assert.deepEqual(P('-a'), { '-': [a] });
    assert.deepEqual(P('-"a"'), { '-': ['a'] });
    assert.deepEqual(P('-[1]'), { '-': [[1]] });
    assert.deepEqual(P('-max(1)'), { '-': [{ max: [1] }] });
    assert.deepEqual(P('-a.b'), { '-': [{ var: 'a.b' }] });
    assert.deepEqual(P('2 - -3'), { '-': [2, -3] });
    assert.deepEqual(P('2 -3'), { '-': [2, 3] });
    assert.deepEqual(P('2--3'), { '-': [2, -3] });
    assert.deepEqual(P('-5 * 2'), { '*': [-5, 2] });
    assert.deepEqual(P('-a * 2'), { '*': [{ '-': [a] }, 2] });
  });
  test('refused numbers: message, offset, and truncation of long ones', () => {
    assert.deepEqual(E('1e400'), { message: 'The number 1e400 cannot be kept exactly; write fewer digits.', offset: 0, line: 1, column: 1 });
    assert.deepEqual(E('-1e400'), { message: 'The number -1e400 cannot be kept exactly; write fewer digits.', offset: 1, line: 1, column: 2 });
    assert.deepEqual(E('a + 1e-400'), { message: 'The number 1e-400 cannot be kept exactly; write fewer digits.', offset: 4, line: 1, column: 5 });
    assert.equal(E('12345678901234567890').message, 'The number 12345678901234567890 cannot be kept exactly; write fewer digits.');
    assert.equal(E('0.1000000000000000000001').message, 'The number 0.1000000000000000000001 cannot be kept exactly; write fewer digits.');
    const forty = '1'.repeat(40);
    assert.equal(E(forty).message, `The number ${forty} cannot be kept exactly; write fewer digits.`);
    assert.equal(E('1'.repeat(41)).message, `The number ${forty}... cannot be kept exactly; write fewer digits.`);
    assert.equal(E('1'.repeat(400)).message, `The number ${forty}... cannot be kept exactly; write fewer digits.`);
    assert.equal(E('-' + '1'.repeat(40)).message, `The number -${'1'.repeat(39)}... cannot be kept exactly; write fewer digits.`);
    assert.equal(E('-' + '1'.repeat(39)).message, `The number -${'1'.repeat(39)} cannot be kept exactly; write fewer digits.`);
  });
});

describe('[rules] text: strings and escapes', () => {
  test('texts read as JSON', () => {
    assert.equal(P('""'), '');
    assert.equal(P('"abc"'), 'abc');
    assert.equal(P('"a\\"b"'), 'a"b');
    assert.equal(P('"\\""'), '"');
    assert.equal(P('"\\\\"'), '\\');
    assert.equal(P('"\\\\\\""'), '\\"');
    assert.equal(P('"a\\nb"'), 'a\nb');
    assert.equal(P('"\\u00e9"'), 'é');
    assert.equal(P('"a b"'), 'a b');
    assert.equal(P('"and"'), 'and');
    assert.equal(P('"é😀"'), 'é😀');
    assert.deepEqual(P('["a", "b"]'), ['a', 'b']);
    assert.deepEqual(P('"a" == "b"'), { '==': ['a', 'b'] });
  });
  test('a text then a name keep their offsets', () => {
    assert.equal(E('"ab" cd').offset, 5);
    assert.equal(E('"a\\"b" cd').offset, 7);
  });
});

describe('[rules] text: names, symbols and tokens', () => {
  test('words that only look like keywords are names', () => {
    for (const w of ['index', 'in_x', 'android', 'order', 'nothing', 'notes', 'nullx', 'trueish', 'falsey', 'a.in', 'or_', 'and1', 'Or', 'AND', 'In', 'NOT', 'True', 'NULL']) {
      assert.deepEqual(P(w), { var: w }, w);
    }
  });
  test('keywords', () => {
    assert.equal(P('true'), true);
    assert.equal(P('false'), false);
    assert.equal(P('null'), null);
    assert.deepEqual(P('[true, false, null]'), [true, false, null]);
    assert.deepEqual(P('true.x'), { var: 'true.x' });
    assert.deepEqual(P('null.x'), { var: 'null.x' });
  });
  test('dotted paths and underscores', () => {
    assert.deepEqual(P('a.b.0'), { var: 'a.b.0' });
    assert.deepEqual(P('_x'), { var: '_x' });
    assert.deepEqual(P('a1.b2'), { var: 'a1.b2' });
    assert.deepEqual(P('x.0.y'), { var: 'x.0.y' });
    assert.deepEqual(P('a.1_b'), { var: 'a.1_b' });
    assert.deepEqual(P('Z9'), { var: 'Z9' });
  });
  test('params in scope become param, others stay var', () => {
    assert.deepEqual(P('rate', { params: ['rate'] }), { param: 'rate' });
    assert.deepEqual(P('rate'), { var: 'rate' });
    assert.deepEqual(P('rate', {}), { var: 'rate' });
    assert.deepEqual(P('rate', { params: [] }), { var: 'rate' });
    assert.deepEqual(P('rate', { params: ['other'] }), { var: 'rate' });
    assert.deepEqual(P('rate.x', { params: ['rate'] }), { var: 'rate.x' });
    assert.deepEqual(P('rate + x', { params: ['rate'] }), { '+': [{ param: 'rate' }, { var: 'x' }] });
    assert.deepEqual(P('a.b', { params: ['a.b'] }), { param: 'a.b' });
  });
  test('symbols with and without spaces', () => {
    assert.deepEqual(P('a<b'), { '<': [a, b] });
    assert.deepEqual(P('a<=b'), { '<=': [a, b] });
    assert.deepEqual(P('a>b'), { '>': [a, b] });
    assert.deepEqual(P('a>=b'), { '>=': [a, b] });
    assert.deepEqual(P('a==b'), { '==': [a, b] });
    assert.deepEqual(P('a===b'), { '===': [a, b] });
    assert.deepEqual(P('a!=b'), { '!=': [a, b] });
    assert.deepEqual(P('a!==b'), { '!==': [a, b] });
    assert.deepEqual(P('a+b'), { '+': [a, b] });
    assert.deepEqual(P('a-b'), { '-': [a, b] });
    assert.deepEqual(P('a*b'), { '*': [a, b] });
    assert.deepEqual(P('a×b'), { '*': [a, b] });
    assert.deepEqual(P('a/b'), { '/': [a, b] });
    assert.deepEqual(P('a÷b'), { '/': [a, b] });
    assert.deepEqual(P('a%b'), { '%': [a, b] });
    assert.deepEqual(P('a in b'), { in: [a, b] });
  });
});

describe('[rules] text: precedence and associativity', () => {
  test('or < and < not < comparison < additive < multiplicative < unary', () => {
    assert.deepEqual(P('a or b and c'), { or: [a, { and: [b, c] }] });
    assert.deepEqual(P('a and b or c'), { or: [{ and: [a, b] }, c] });
    assert.deepEqual(P('not a and b'), { and: [{ '!': [a] }, b] });
    assert.deepEqual(P('not a or b'), { or: [{ '!': [a] }, b] });
    assert.deepEqual(P('not a == b'), { '!': [{ '==': [a, b] }] });
    assert.deepEqual(P('not a + b'), { '!': [{ '+': [a, b] }] });
    assert.deepEqual(P('a == b + c'), { '==': [a, { '+': [b, c] }] });
    assert.deepEqual(P('a + b == c'), { '==': [{ '+': [a, b] }, c] });
    assert.deepEqual(P('a < b + c * d'), { '<': [a, { '+': [b, { '*': [c, d] }] }] });
    assert.deepEqual(P('a * b + c'), { '+': [{ '*': [a, b] }, c] });
    assert.deepEqual(P('a + b * c'), { '+': [a, { '*': [b, c] }] });
    assert.deepEqual(P('a % b + c'), { '+': [{ '%': [a, b] }, c] });
    assert.deepEqual(P('-a + b'), { '+': [{ '-': [a] }, b] });
    assert.deepEqual(P('-a - b'), { '-': [{ '-': [a] }, b] });
    assert.deepEqual(P('a - -b'), { '-': [a, { '-': [b] }] });
    assert.deepEqual(P('a in b and c'), { and: [{ in: [a, b] }, c] });
    assert.deepEqual(P('a and b in c'), { and: [a, { in: [b, c] }] });
  });
  test('not nests and takes a comparison, not a conjunction', () => {
    assert.deepEqual(P('not not a'), { '!': [{ '!': [a] }] });
    assert.deepEqual(P('not (a and b)'), { '!': [{ and: [a, b] }] });
    assert.deepEqual(P('not(a)'), { '!': [a] });
    assert.deepEqual(P('not a < b'), { '!': [{ '<': [a, b] }] });
    assert.deepEqual(P('a and not b'), { and: [a, { '!': [b] }] });
    assert.deepEqual(P('a or not b and c'), { or: [a, { and: [{ '!': [b] }, c] }] });
  });
  test('and / or chains are flat; grouping keeps nesting', () => {
    assert.deepEqual(P('a or b or c'), { or: [a, b, c] });
    assert.deepEqual(P('a or b or c or d'), { or: [a, b, c, d] });
    assert.deepEqual(P('a and b and c'), { and: [a, b, c] });
    assert.deepEqual(P('a and b and c and d'), { and: [a, b, c, d] });
    assert.deepEqual(P('(a or b) or c'), { or: [{ or: [a, b] }, c] });
    assert.deepEqual(P('a or (b or c)'), { or: [a, { or: [b, c] }] });
    assert.deepEqual(P('(a and b) and c'), { and: [{ and: [a, b] }, c] });
    assert.deepEqual(P('a and (b and c)'), { and: [a, { and: [b, c] }] });
    assert.deepEqual(P('a or b and c or d'), { or: [a, { and: [b, c] }, d] });
    assert.deepEqual(P('a and b or c and d'), { or: [{ and: [a, b] }, { and: [c, d] }] });
    assert.deepEqual(P('(a or b) and (c or d)'), { and: [{ or: [a, b] }, { or: [c, d] }] });
  });
  test('+ and * chains are flat; every other operator nests to the left', () => {
    assert.deepEqual(P('a + b + c'), { '+': [a, b, c] });
    assert.deepEqual(P('a + b + c + d'), { '+': [a, b, c, d] });
    assert.deepEqual(P('a * b * c'), { '*': [a, b, c] });
    assert.deepEqual(P('a * b × c'), { '*': [a, b, c] });
    assert.deepEqual(P('a × b * c × d'), { '*': [a, b, c, d] });
    assert.deepEqual(P('(a + b) + c'), { '+': [{ '+': [a, b] }, c] });
    assert.deepEqual(P('a + (b + c)'), { '+': [a, { '+': [b, c] }] });
    assert.deepEqual(P('(a * b) * c'), { '*': [{ '*': [a, b] }, c] });
    assert.deepEqual(P('a - b - c'), { '-': [{ '-': [a, b] }, c] });
    assert.deepEqual(P('a - b - c - d'), { '-': [{ '-': [{ '-': [a, b] }, c] }, d] });
    assert.deepEqual(P('a / b / c'), { '/': [{ '/': [a, b] }, c] });
    assert.deepEqual(P('a ÷ b ÷ c'), { '/': [{ '/': [a, b] }, c] });
    assert.deepEqual(P('a % b % c'), { '%': [{ '%': [a, b] }, c] });
    assert.deepEqual(P('a - b + c'), { '+': [{ '-': [a, b] }, c] });
    assert.deepEqual(P('a + b - c'), { '-': [{ '+': [a, b] }, c] });
    assert.deepEqual(P('a + b + c - d'), { '-': [{ '+': [a, b, c] }, d] });
    assert.deepEqual(P('a + b - c + d'), { '+': [{ '-': [{ '+': [a, b] }, c] }, d] });
    assert.deepEqual(P('a + b - c - d'), { '-': [{ '-': [{ '+': [a, b] }, c] }, d] });
    assert.deepEqual(P('a - b + c + d'), { '+': [{ '-': [a, b] }, c, d] });
    assert.deepEqual(P('a * b / c'), { '/': [{ '*': [a, b] }, c] });
    assert.deepEqual(P('a / b * c'), { '*': [{ '/': [a, b] }, c] });
    assert.deepEqual(P('a * b * c / d'), { '/': [{ '*': [a, b, c] }, d] });
    assert.deepEqual(P('a / b * c * d'), { '*': [{ '/': [a, b] }, c, d] });
    assert.deepEqual(P('a * b % c * d'), { '*': [{ '%': [{ '*': [a, b] }, c] }, d] });
  });
  test('chained comparisons: only < and <= may repeat, as one list', () => {
    assert.deepEqual(P('a < b < c'), { '<': [a, b, c] });
    assert.equal(E('a < b < c < d').message.startsWith('Comparisons cannot be chained'), true); // a between test has three operands
    assert.deepEqual(P('a <= b <= c'), { '<=': [a, b, c] });
    assert.equal(E('a <= b <= c <= d').message.startsWith('Comparisons cannot be chained'), true);
    assert.deepEqual(P('a < b + 1 < c'), { '<': [a, { '+': [b, 1] }, c] });
    assert.deepEqual(P('(a < b) < c'), { '<': [{ '<': [a, b] }, c] });
    assert.deepEqual(P('a < (b < c)'), { '<': [a, { '<': [b, c] }] });
    for (const op of ['==', '===', '!=', '!==', '>', '>=', 'in']) assert.equal(E(`a ${op} b ${op} c`).message.startsWith('Comparisons cannot be chained'), true, op);
  });
  test('every comparison operator', () => {
    for (const op of ['==', '===', '!=', '!==', '<', '<=', '>', '>=', 'in']) assert.deepEqual(P(`a ${op} b`), { [op]: [a, b] }, op);
  });
});

describe('[rules] text: atoms, lists, records and calls', () => {
  test('grouping returns the inner expression unchanged', () => {
    assert.deepEqual(P('(a)'), a);
    assert.deepEqual(P('((a))'), a);
    assert.deepEqual(P('(a or b)'), { or: [a, b] });
    assert.deepEqual(P('(1)'), 1);
  });
  test('lists', () => {
    assert.deepEqual(P('[]'), []);
    assert.deepEqual(P('[1]'), [1]);
    assert.deepEqual(P('[1, 2, 3]'), [1, 2, 3]);
    assert.deepEqual(P('[1,2,3]'), [1, 2, 3]);
    assert.deepEqual(P('[[1], [2, [3]]]'), [[1], [2, [3]]]);
    assert.deepEqual(P('[a or b, c and d]'), [{ or: [a, b] }, { and: [c, d] }]);
    assert.deepEqual(P('[ ]'), []);
  });
  test('records', () => {
    assert.deepEqual(P('{}'), {});
    assert.deepEqual(P('{a: 1}'), { a: 1 });
    assert.deepEqual(P('{a: 1, b: 2}'), { a: 1, b: 2 });
    assert.deepEqual(P('{"a b": 1, c: [2]}'), { 'a b': 1, c: [2] });
    assert.deepEqual(P('{ a : 1 }'), { a: 1 });
    assert.deepEqual(P('{a: b or c}'), { a: { or: [b, c] } });
    assert.deepEqual(P('{a: {b: 1}}'), { a: { b: 1 } });
    assert.deepEqual(P('{and: 1, in: 2, true: 3}'), { and: 1, in: 2, true: 3 });
    assert.deepEqual(Object.keys(P('{z: 1, a: 2, m: 3}') as object), ['z', 'a', 'm']);
    assert.deepEqual(P('{a: 1, a: 2}'), { a: 2 });
  });
  test('a record key __proto__ is an own data property', () => {
    for (const t of ['{"__proto__": 1}', '{__proto__: 1}']) {
      const o = P(t) as Record<string, unknown>;
      assert.equal(Object.getPrototypeOf(o), Object.prototype);
      assert.ok(Object.prototype.hasOwnProperty.call(o, '__proto__'));
      assert.equal(o['__proto__'], 1);
      assert.deepEqual(Object.keys(o), ['__proto__']);
    }
    const o = P('{"__proto__": {x: 1}, y: 2}') as Record<string, unknown>;
    assert.deepEqual(Object.keys(o), ['__proto__', 'y']);
    assert.equal((o as { x?: number }).x, undefined);
    const desc = Object.getOwnPropertyDescriptor(o, 'y')!;
    assert.deepEqual([desc.writable, desc.enumerable, desc.configurable], [true, true, true]);
  });
  test('calls', () => {
    assert.deepEqual(P('max()'), { max: [] });
    assert.deepEqual(P('max(1)'), { max: [1] });
    assert.deepEqual(P('max(1, 2, 3)'), { max: [1, 2, 3] });
    assert.deepEqual(P('max (1, 2)'), { max: [1, 2] });
    assert.deepEqual(P('round(x, 2)'), { round: [{ var: 'x' }, 2] });
    assert.deepEqual(P('if(a or b, 1, 2)'), { if: [{ or: [a, b] }, 1, 2] });
    assert.deepEqual(P('max(min(1, 2), 3)'), { max: [{ min: [1, 2] }, 3] });
    assert.deepEqual(P('max(1, 2) + 1'), { '+': [{ max: [1, 2] }, 1] });
    assert.deepEqual(P('max("a")'), { max: ['a'] });
    assert.deepEqual(P('and(a, b)'), { and: [a, b] });
    assert.deepEqual(P('or(a)'), { or: [a] });
    assert.deepEqual(P('in(a, [1])'), { in: [a, [1]] });
    assert.deepEqual(P('and()'), { and: [] });
  });
  test('call aliases for operators without an identifier name', () => {
    assert.deepEqual(P('truthy(a)'), { '!!': [a] });
    assert.deepEqual(P('ternary(a, 1, 2)'), { '?:': [a, 1, 2] });
    assert.equal(E('!!(a)').message, 'Unexpected character "!".');
  });
  test('var and param: one text argument is the short form, anything else keeps its list', () => {
    assert.deepEqual(P('var("a b")'), { var: 'a b' });
    assert.deepEqual(P('var("a", 1)'), { var: ['a', 1] });
    assert.deepEqual(P('var("a", "b")'), { var: ['a', 'b'] });
    assert.deepEqual(P('var(a)'), { var: [a] });
    assert.deepEqual(P('var(1)'), { var: [1] });
    assert.deepEqual(P('var(["a"])'), { var: [['a']] });
    assert.deepEqual(P('var()'), { var: [] });
    assert.deepEqual(P('param("x")'), { param: 'x' });
    assert.deepEqual(P('param("x", 1)'), { param: ['x', 1] });
    assert.deepEqual(P('param(1)'), { param: [1] });
    assert.deepEqual(P('param()'), { param: [] });
    assert.deepEqual(P('min("a")'), { min: ['a'] });
    assert.deepEqual(P('var("")'), { var: '' });
  });
  test('rule calls keep a record argument as a record', () => {
    assert.deepEqual(P('rule("fuel", {km: km, free: 15}, {version: 3})'), { rule: ['fuel', { km: { var: 'km' }, free: 15 }, { version: 3 }] });
    assert.deepEqual(P('rule("k")'), { rule: ['k'] });
    assert.deepEqual(P('rule()'), { rule: [] });
  });
});

describe('[rules] text: printed sentences', () => {
  const pr = (e: unknown, params?: string[]) => printExpr(e, params ? { params } : undefined);

  test('scalars', () => {
    assert.equal(pr(null), 'null');
    assert.equal(pr(undefined), 'null');
    assert.equal(pr(0), '0');
    assert.equal(pr(1), '1');
    assert.equal(pr(-5), '-5');
    assert.equal(pr(1.5), '1.5');
    assert.equal(pr(-0), '-0');
    assert.equal(pr(1e21), '1e+21');
    assert.equal(pr(true), 'true');
    assert.equal(pr(false), 'false');
    assert.equal(pr(''), '""');
    assert.equal(pr('a"b'), '"a\\"b"');
    assert.equal(pr('a\nb'), '"a\\nb"');
    assert.equal(pr('é'), '"é"');
  });
  test('values with no text form print as json', () => {
    assert.equal(pr(NaN), '⟨json null⟩');
    assert.equal(pr(Infinity), '⟨json null⟩');
    assert.equal(pr(-Infinity), '⟨json null⟩');
    assert.equal(pr(10n), '⟨json null⟩');
    assert.equal(pr(Symbol('x')), '⟨json null⟩');
    assert.equal(pr(() => 1), '⟨json null⟩');
    assert.equal(pr({ '+': [1, Infinity] }), '1 + ⟨json null⟩');
    assert.equal(pr({ evil: [1] }), '⟨json {"evil":[1]}⟩');
    assert.equal(pr({ evil: [1, 'a'] }), '⟨json {"evil":[1,"a"]}⟩');
    assert.equal(pr({ '+': 1 }), '{"+": 1}');
    assert.equal(pr({ max: 1 }), '{max: 1}');
    assert.equal(pr({ max: 'x' }), '{max: "x"}');
    assert.equal(pr({ rule: 'k' }), '{rule: "k"}');
    assert.equal(pr({ '-': 1 }), '{"-": 1}');
    const cyc: { evil: unknown[] } = { evil: [] };
    cyc.evil.push(cyc);
    assert.equal(pr(cyc), '⟨json null⟩');
  });
  test('lists and records', () => {
    assert.equal(pr([]), '[]');
    assert.equal(pr([1]), '[1]');
    assert.equal(pr([1, 'a', null]), '[1, "a", null]');
    assert.equal(pr([[1], []]), '[[1], []]');
    assert.equal(pr([{ or: [a, b] }, { and: [a, b] }]), '[a or b, a and b]');
    assert.equal(pr({}), '{}');
    assert.equal(pr({ a: 1 }), '{a: 1}');
    assert.equal(pr({ a: 1, b: 2 }), '{a: 1, b: 2}');
    assert.equal(pr({ 'a b': 1 }), '{"a b": 1}');
    assert.equal(pr({ '1a': 1, _b: 2 }), '{"1a": 1, _b: 2}');
    assert.equal(pr({ '"': 1 }), '{"\\"": 1}');
    assert.equal(pr({ and: 1, x: 2 }), '{and: 1, x: 2}');
    assert.equal(pr({ a: [1], b: 2 }), '{a: [1], b: 2}');
    assert.equal(pr({ a: { or: [a, b] } }), '{a: a or b}');
    assert.equal(pr({ a: { b: [] } }), '{a: ⟨json {"b":[]}⟩}');
    assert.equal(pr({ a: 1, b: { '+': [a, b] } }), '{a: 1, b: a + b}');
  });
  test('var and param', () => {
    assert.equal(pr(a), 'a');
    assert.equal(pr({ var: 'a.b.0' }), 'a.b.0');
    assert.equal(pr({ var: '_x1' }), '_x1');
    assert.equal(pr({ var: 'a b' }), 'var("a b")');
    assert.equal(pr({ var: '' }), 'var("")');
    assert.equal(pr({ var: '1a' }), 'var("1a")');
    assert.equal(pr({ var: 'a.' }), 'var("a.")');
    assert.equal(pr({ var: '.a' }), 'var(".a")');
    assert.equal(pr({ var: 'a-b' }), 'var("a-b")');
    assert.equal(pr({ var: 'é' }), 'var("é")');
    for (const k of ['true', 'false', 'null', 'and', 'or', 'not', 'in']) assert.equal(pr({ var: k }), `var("${k}")`, k);
    assert.equal(pr({ var: 'nothing' }), 'nothing');
    assert.equal(pr({ var: 'rate' }, ['rate']), 'var("rate")');
    assert.equal(pr({ var: 'rate' }, ['other']), 'rate');
    assert.equal(pr({ param: 'rate' }, ['rate']), 'rate');
    assert.equal(pr({ param: 'rate' }, ['other']), 'param("rate")');
    assert.equal(pr({ param: 'rate' }), 'param("rate")');
    assert.equal(pr({ param: 'rate' }, []), 'param("rate")');
    assert.equal(pr({ param: 'and' }, ['and']), 'param("and")');
    assert.equal(pr({ param: 'a b' }, ['a b']), 'param("a b")');
    assert.equal(pr({ param: 'a.b' }, ['a.b']), 'a.b');
  });
  // a name that is not a text or a list is the record it is (it reads back as that record; `⟨json …⟩` never parses, and this text did)
  test('var and param with a list', () => {
    assert.equal(pr({ var: ['a', 1] }), 'var("a", 1)');
    assert.equal(pr({ var: ['a', 'b'] }), 'var("a", "b")');
    assert.equal(pr({ var: ['a', { '+': [a, b] }] }), 'var("a", a + b)');
    assert.equal(pr({ var: ['a', { or: [a, b] }] }), 'var("a", a or b)');
    assert.equal(pr({ var: [] }), 'var()');
    assert.equal(pr({ var: [1] }), 'var(1)');
    assert.equal(pr({ var: [['a']] }), 'var(["a"])');
    assert.equal(pr({ var: ['a'] }), '{var: ["a"]}');
    assert.equal(pr({ var: 5 }), '{var: 5}');
    assert.equal(pr({ var: null }), '{var: null}');
    assert.equal(pr({ var: { x: 1 } }), '{var: {x: 1}}');
    assert.equal(pr({ param: ['a', 1] }), 'param("a", 1)');
    assert.equal(pr({ param: [] }), 'param()');
    assert.equal(pr({ param: ['a'] }), '{param: ["a"]}');
    assert.equal(pr({ param: 7 }), '{param: 7}');
  });
  test('+ and *: n-ary, parenthesised by strength, same first operand kept grouped', () => {
    assert.equal(pr({ '+': [a, b] }), 'a + b');
    assert.equal(pr({ '+': [a, b, c] }), 'a + b + c');
    assert.equal(pr({ '*': [a, b] }), 'a × b');
    assert.equal(pr({ '*': [a, b, c] }), 'a × b × c');
    assert.equal(pr({ '+': [a, { '*': [b, c] }] }), 'a + b × c');
    assert.equal(pr({ '+': [{ '*': [a, b] }, c] }), 'a × b + c');
    assert.equal(pr({ '*': [{ '+': [a, b] }, c] }), '(a + b) × c');
    assert.equal(pr({ '*': [a, { '+': [b, c] }] }), 'a × (b + c)');
    assert.equal(pr({ '+': [{ '+': [a, b] }, c] }), '(a + b) + c');
    assert.equal(pr({ '+': [a, { '+': [b, c] }] }), 'a + (b + c)');
    assert.equal(pr({ '*': [{ '*': [a, b] }, c] }), '(a × b) × c');
    assert.equal(pr({ '*': [a, { '*': [b, c] }] }), 'a × (b × c)');
    assert.equal(pr({ '+': [{ '-': [a, b] }, c] }), 'a - b + c');
    assert.equal(pr({ '+': [{ and: [a, b] }, c] }), '(a and b) + c');
    assert.equal(pr({ '+': [{ '==': [a, b] }, c] }), '(a == b) + c');
    assert.equal(pr({ '+': [{ '-': [a] }, b] }), '-a + b');
    assert.equal(pr({ '+': [a, { '-': [b] }] }), 'a + -b');
    assert.equal(pr({ '+': [a] }), '⟨json {"+":[{"var":"a"}]}⟩');
    assert.equal(pr({ '+': [] }), '⟨json {"+":[]}⟩');
    assert.equal(pr({ '*': [] }), '⟨json {"*":[]}⟩');
    assert.equal(pr({ '*': [a] }), '⟨json {"*":[{"var":"a"}]}⟩');
  });
  test('and / or', () => {
    assert.equal(pr({ and: [a, b] }), 'a and b');
    assert.equal(pr({ or: [a, b, c] }), 'a or b or c');
    assert.equal(pr({ and: [a, b, c] }), 'a and b and c');
    assert.equal(pr({ and: [{ or: [a, b] }, c] }), '(a or b) and c');
    assert.equal(pr({ and: [a, { or: [b, c] }] }), 'a and (b or c)');
    assert.equal(pr({ or: [{ and: [a, b] }, c] }), 'a and b or c');
    assert.equal(pr({ or: [a, { and: [b, c] }] }), 'a or b and c');
    assert.equal(pr({ or: [{ or: [a, b] }, c] }), '(a or b) or c');
    assert.equal(pr({ or: [a, { or: [b, c] }] }), 'a or (b or c)');
    assert.equal(pr({ and: [{ and: [a, b] }, c] }), '(a and b) and c');
    assert.equal(pr({ and: [a, { and: [b, c] }] }), 'a and (b and c)');
    assert.equal(pr({ and: [{ '!': [a] }, b] }), 'not a and b');
    assert.equal(pr({ and: [{ '==': [a, b] }, { '<': [a, c] }] }), 'a == b and a < c');
    assert.equal(pr({ and: [a] }), 'and(a)');
    assert.equal(pr({ or: [a] }), 'or(a)');
    assert.equal(pr({ and: [] }), 'and()');
    assert.equal(pr({ or: [] }), 'or()');
    assert.equal(pr({ and: [{ or: [a] }, b] }), 'or(a) and b');
  });
  test('-: negation, subtraction and the number special case', () => {
    assert.equal(pr({ '-': [a] }), '-a');
    assert.equal(pr({ '-': [5] }), '-(5)');
    assert.equal(pr({ '-': [-5] }), '-(-5)');
    assert.equal(pr({ '-': [1.5] }), '-(1.5)');
    assert.equal(pr({ '-': ['s'] }), '-"s"');
    assert.equal(pr({ '-': [null] }), '-null');
    assert.equal(pr({ '-': [true] }), '-true');
    assert.equal(pr({ '-': [[1]] }), '-[1]');
    assert.equal(pr({ '-': [{ max: [a] }] }), '-max(a)');
    assert.equal(pr({ '-': [{ '-': [a] }] }), '-(-a)');
    assert.equal(pr({ '-': [{ '+': [a, b] }] }), '-(a + b)');
    assert.equal(pr({ '-': [{ '*': [a, b] }] }), '-(a × b)');
    assert.equal(pr({ '-': [{ '!': [a] }] }), '-(not a)');
    assert.equal(pr({ '-': [a, b] }), 'a - b');
    assert.equal(pr({ '-': [a, { '-': [b, c] }] }), 'a - (b - c)');
    assert.equal(pr({ '-': [{ '-': [a, b] }, c] }), '(a - b) - c');
    assert.equal(pr({ '-': [{ '+': [a, b] }, c] }), 'a + b - c');
    assert.equal(pr({ '-': [a, { '+': [b, c] }] }), 'a - (b + c)');
    assert.equal(pr({ '-': [{ '*': [a, b] }, c] }), 'a × b - c');
    assert.equal(pr({ '-': [a, { '*': [b, c] }] }), 'a - b × c');
    assert.equal(pr({ '-': [a, -5] }), 'a - -5');
    assert.equal(pr({ '-': [{ '-': [a] }, b] }), '-a - b');
    assert.equal(pr({ '-': [a, b, c] }), '⟨json {"-":[{"var":"a"},{"var":"b"},{"var":"c"}]}⟩');
    assert.equal(pr({ '-': [] }), '⟨json {"-":[]}⟩');
  });
  test('/ and %', () => {
    assert.equal(pr({ '/': [a, b] }), 'a / b');
    assert.equal(pr({ '%': [a, b] }), 'a % b');
    assert.equal(pr({ '/': [{ '/': [a, b] }, c] }), '(a / b) / c');
    assert.equal(pr({ '/': [a, { '/': [b, c] }] }), 'a / (b / c)');
    assert.equal(pr({ '%': [{ '%': [a, b] }, c] }), '(a % b) % c');
    assert.equal(pr({ '*': [{ '/': [a, b] }, c] }), 'a / b × c');
    assert.equal(pr({ '/': [{ '*': [a, b] }, c] }), 'a × b / c');
    assert.equal(pr({ '/': [a, { '*': [b, c] }] }), 'a / (b × c)');
    assert.equal(pr({ '/': [{ '+': [a, b] }, c] }), '(a + b) / c');
    assert.equal(pr({ '+': [{ '/': [a, b] }, c] }), 'a / b + c');
    assert.equal(pr({ '/': [{ '%': [a, b] }, c] }), 'a % b / c');
    assert.equal(pr({ '/': [a] }), '⟨json {"/":[{"var":"a"}]}⟩');
    assert.equal(pr({ '/': [a, b, c] }), '⟨json {"/":[{"var":"a"},{"var":"b"},{"var":"c"}]}⟩');
    assert.equal(pr({ '%': [a] }), '⟨json {"%":[{"var":"a"}]}⟩');
    assert.equal(pr({ '%': [a, b, c] }), '⟨json {"%":[{"var":"a"},{"var":"b"},{"var":"c"}]}⟩');
  });
  test('comparisons', () => {
    for (const op of ['==', '===', '!=', '!==', '<', '<=', '>', '>=', 'in']) assert.equal(pr({ [op]: [a, b] }), `a ${op} b`, op);
    assert.equal(pr({ '<': [a, b, c] }), 'a < b < c');
    assert.equal(pr({ '<=': [a, b, c] }), 'a <= b <= c');
    assert.equal(pr({ '<': [a, b, c, d] }), '⟨json {"<":[{"var":"a"},{"var":"b"},{"var":"c"},{"var":"d"}]}⟩');
    assert.equal(pr({ '<=': [a, b, c, d] }), '⟨json {"<=":[{"var":"a"},{"var":"b"},{"var":"c"},{"var":"d"}]}⟩');
    assert.equal(pr({ '<': [a] }), '⟨json {"<":[{"var":"a"}]}⟩');
    assert.equal(pr({ '<=': [] }), '⟨json {"<=":[]}⟩');
    for (const op of ['==', '===', '!=', '!==', '>', '>=']) {
      assert.equal(pr({ [op]: [a, b, c] }), `⟨json {"${op}":[{"var":"a"},{"var":"b"},{"var":"c"}]}⟩`, op);
      assert.equal(pr({ [op]: [a] }), `⟨json {"${op}":[{"var":"a"}]}⟩`, op);
    }
    assert.equal(pr({ in: [a] }), 'in(a)');
    assert.equal(pr({ in: [a, b, c] }), 'in(a, b, c)');
    assert.equal(pr({ in: [] }), 'in()');
    assert.equal(pr({ '==': [{ '==': [a, b] }, c] }), '(a == b) == c');
    assert.equal(pr({ '==': [a, { '==': [b, c] }] }), 'a == (b == c)');
    assert.equal(pr({ '<': [{ '<': [a, b] }, c] }), '(a < b) < c');
    assert.equal(pr({ in: [a, { in: [b, c] }] }), 'a in (b in c)');
    assert.equal(pr({ '==': [{ '+': [a, b] }, c] }), 'a + b == c');
    assert.equal(pr({ '==': [{ and: [a, b] }, c] }), '(a and b) == c');
    assert.equal(pr({ '==': [{ '!': [a] }, b] }), '(not a) == b');
    assert.equal(pr({ '<': [{ '+': [a, b] }, { '*': [c, d] }, 3] }), 'a + b < c × d < 3');
  });
  test('not', () => {
    assert.equal(pr({ '!': [a] }), 'not a');
    assert.equal(pr({ '!': [{ '!': [a] }] }), 'not not a');
    assert.equal(pr({ '!': [{ and: [a, b] }] }), 'not (a and b)');
    assert.equal(pr({ '!': [{ or: [a, b] }] }), 'not (a or b)');
    assert.equal(pr({ '!': [{ '==': [a, b] }] }), 'not a == b');
    assert.equal(pr({ '!': [{ '+': [a, b] }] }), 'not a + b');
    assert.equal(pr({ '!': [{ '-': [a] }] }), 'not -a');
    assert.equal(pr({ '!': [a, b] }), '⟨json {"!":[{"var":"a"},{"var":"b"}]}⟩');
    assert.equal(pr({ '!': [] }), '⟨json {"!":[]}⟩');
    assert.equal(pr({ '!': a }), '{"!": a}');
    assert.equal(pr({ '!': 5 }), '{"!": 5}');
    assert.equal(pr({ '!': { or: [a, b] } }), '{"!": a or b}');
    assert.equal(pr({ and: [a, { '!': b }] }), 'a and {"!": b}');
  });
  test('calls, aliases and rule', () => {
    assert.equal(pr({ max: [] }), 'max()');
    assert.equal(pr({ max: [a, b] }), 'max(a, b)');
    assert.equal(pr({ max: [{ or: [a, b] }, c] }), 'max(a or b, c)');
    assert.equal(pr({ max: [{ max: [a] }] }), 'max(max(a))');
    assert.equal(pr({ if: [a, 1, 2] }), 'if(a, 1, 2)');
    assert.equal(pr({ '!!': [a] }), 'truthy(a)');
    assert.equal(pr({ '?:': [a, 1, 2] }), 'ternary(a, 1, 2)');
    assert.equal(pr({ '+': [{ max: [a] }, 1] }), 'max(a) + 1');
    assert.equal(pr({ '-': [{ max: [a] }, 1] }), 'max(a) - 1');
    assert.equal(pr({ rule: [] }), 'rule()');
    assert.equal(pr({ rule: ['k'] }), 'rule("k")');
    assert.equal(pr({ rule: ['k', { a: 1 }, { version: 2 }] }), 'rule("k", {a: 1}, {version: 2})');
    assert.equal(pr({ rule: ['k', { '+': [a, b] }] }), 'rule("k", {"+": [a, b]})');
    assert.equal(pr({ rule: ['k', { max: [a] }] }), 'rule("k", {max: [a]})');
    assert.equal(pr({ rule: ['k', { a: { '+': [a, b] } }] }), 'rule("k", {a: a + b})');
    assert.equal(pr({ rule: [{ '+': [1, 2] }] }), 'rule(1 + 2)');
    assert.equal(pr({ rule: [{ '+': [1, 2] }, { x: 1 }] }), 'rule(1 + 2, {x: 1})');
    assert.equal(pr({ rule: [{ a: 1 }] }), 'rule({a: 1})');
    assert.equal(pr({ rule: ['k', [1, 2]] }), 'rule("k", [1, 2])');
    assert.equal(pr({ rule: ['k', 'v', null] }), 'rule("k", "v", null)');
    assert.equal(pr({ rule: ['k', { or: [a, b] }] }), 'rule("k", {or: [a, b]})');
    assert.equal(pr({ rule: ['k', {}] }), 'rule("k", {})');
    assert.equal(pr({ rule: [a, { x: { or: [a, b] } }] }), 'rule(a, {x: a or b})');
  });
  test('depth and failures', () => {
    let d: unknown = 1;
    for (let i = 0; i < 50_000; i++) d = { '!': [d] };
    assert.equal(pr(d), '⟨expression too deeply nested to print⟩');
    let l: unknown = 1;
    for (let i = 0; i < 50_000; i++) l = [l];
    assert.equal(pr(l), '⟨expression too deeply nested to print⟩');
    const boom = { get '+'(): unknown { throw new Error('boom'); } };
    assert.throws(() => pr(boom), /boom/);
  });
});

describe('[rules] text: round trips are exact', () => {
  const rt = (e: unknown, params?: string[]) => {
    const scope = params ? { params } : undefined;
    const t = printExpr(e, scope);
    assert.deepEqual(P(t, scope), e, t);
    assert.equal(printExpr(P(t, scope), scope), t);
  };
  test('worked expressions', () => {
    const cases: unknown[] = [
      { '*': [{ '+': [a, b] }, c] }, { '+': [a, { '*': [b, c] }] }, { '-': [{ '-': [a, b] }, c] }, { '-': [a, { '-': [b, c] }] },
      { '/': [{ '/': [a, b] }, c] }, { '/': [a, { '/': [b, c] }] }, { '%': [a, { '%': [b, c] }] },
      { '-': [5] }, { '-': [-5] }, { '-': [{ '-': [a] }] }, { '-': [a, -5] }, { '*': [-1, { '-': [a] }] }, -5, -0, 0.1,
      { '+': [{ '+': [a, b] }, c] }, { '+': [a, { '+': [b, c] }] }, { '+': [a, b, c] }, { '*': [{ '*': [a, b] }, c] }, { '*': [a, b, c] },
      { and: [a, b, c] }, { or: [a, b, c] }, { and: [{ or: [a, b] }, c] }, { or: [{ or: [a, b] }, c] }, { or: [a, { or: [b, c] }] },
      { '!': [{ and: [a, b] }] }, { '!': [{ '!': [a] }] }, { '!': a }, { and: [a, { '!': b }] },
      { '<': [a, b, c] }, { '<=': [a, b, c] }, { '<': [{ '<': [a, b] }, c] }, { '==': [{ '==': [a, b] }, c] }, { in: [a, [1, 2]] }, { in: [a] },
      { var: ['a', 1] }, { var: [] }, { param: [] }, { var: 'a b' }, { var: 'and' }, { var: '' },
      { rule: ['k', { a: 1, b: a }, { version: 2 }] }, { rule: ['k', { '+': [a, b] }] }, { rule: [{ '+': [a, b] }, {}] },
      { '!!': [a] }, { '?:': [a, 1, 2] }, { max: [] }, { max: [{ or: [a, b] }, c] },
      [], [1, [2, []]], {}, { a: 1 }, { a: 1, b: [2] }, { 'a b': { or: [a, b] } }, 'x', '', 'a"\\\n', null, true, false,
      { '+': [1, 2] }, { '+': [1.5, -2.5e-7] }, { '+': [1e21, 5e-324] },
    ];
    for (const e of cases) rt(e);
    for (const e of cases) rt(e, ['a', 'b', 'c']);
  });
  test('names that clash with words and params', () => {
    for (const name of ['and', 'or', 'not', 'in', 'true', 'null', 'a.b', 'é', '', 'x y', '1', 'rate']) {
      for (const params of [undefined, ['rate'], [name]]) {
        rt({ var: name }, params);
        rt({ param: name }, params);
        rt({ '+': [{ var: name }, { param: name }] }, params);
      }
    }
  });
});

describe('[rules] text: shared names', () => {
  test('operators', () => {
    for (const op of ['+', '-', '*', '/', '%', 'and', 'or', '!', '!!', '?:', 'if', 'var', 'max', 'min', 'in', 'rule', '==', '<=', 'cat']) assert.equal(isOperator(op), true, op);
    for (const op of ['', 'evil', 'truthy', 'ternary', 'param ', 'Max', 'toString', 'constructor', '__proto__', 'not']) assert.equal(isOperator(op), false, op);
  });
  test('aliases map in both directions', () => {
    assert.deepEqual({ ...CALL_ALIASES }, { '!!': 'truthy', '?:': 'ternary' });
    assert.deepEqual({ ...ALIAS_TARGETS }, { truthy: '!!', ternary: '?:' });
  });
  test('keywords and identifier patterns', () => {
    assert.deepEqual([...KEYWORDS].sort(), ['and', 'false', 'in', 'not', 'null', 'or', 'true']);
    for (const s of ['a', '_', 'A1', '_a_b', 'z9']) assert.equal(IDENTIFIER.test(s), true, s);
    for (const s of ['', '1a', 'a.b', 'a b', 'a-b', 'é', 'a\n', '\na']) assert.equal(IDENTIFIER.test(s), false, JSON.stringify(s));
    for (const s of ['a', 'a.b', 'a.0', 'a.b.0', '_x.1_2', 'a.0.b']) assert.equal(BARE_PATH.test(s), true, s);
    for (const s of ['', '1a', '.a', 'a.', 'a..b', 'a.-1', 'a b', 'a.b c', 'a\n', 'é', '$.a']) assert.equal(BARE_PATH.test(s), false, JSON.stringify(s));
  });
});
