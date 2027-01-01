import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { printExpr } from './print.ts';
import { parseExpr } from './parse.ts';
import { evaluate, LOGIC_OPERATORS_V2 } from '../eval/evaluate.ts';

const P = (text: string, scope?: { params?: string[] }): unknown => {
  const r = parseExpr(text, scope);
  if (!r.ok) throw new Error(`${text}: ${r.error.message} at ${r.error.offset}`);
  return r.expr;
};
const perr = (text: string) => {
  const r = parseExpr(text);
  if (r.ok) assert.fail(`expected "${text}" not to parse`);
  return r.error;
};

// A local arbitrary over the allowlist, depth <= 4. Everything it makes has a text form.
const IDENT = fc.stringMatching(/^[a-z_][a-z0-9_]{0,6}$/);
const PATH = fc.oneof(IDENT, fc.tuple(IDENT, IDENT).map(([a, b]) => `${a}.${b}`), fc.tuple(IDENT, fc.nat(9)).map(([a, n]) => `${a}.${n}`));
const WEIRD = fc.oneof(fc.constant(''), fc.constant('$.x'), fc.constant('a.-1'), fc.constant('and'), fc.constant('true'), fc.string({ maxLength: 6 }));
const leaf: fc.Arbitrary<unknown> = fc.oneof(
  fc.integer({ min: -50, max: 50 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((n) => !Object.is(n, -0)),
  fc.string({ maxLength: 8 }),
  fc.boolean(),
  fc.constant(null),
  PATH.map((p) => ({ var: p })),
  WEIRD.map((p) => ({ var: p })),
  IDENT.map((p) => ({ param: p })),
);
const INFIX_N = ['+', '*', 'and', 'or'];
const INFIX_2 = ['-', '/', '%', '==', '===', '!=', '!==', '>', '>=', 'in'];
const CALLS = ['if', 'min', 'max', 'round', 'cat', 'substr', 'length', 'abs', 'floor', 'ceil', 'coalesce', 'filter', 'map', 'reduce', 'all', 'some', 'none', 'find', 'sum', 'count', 'merge', 'missing', 'missing_some', 'add_days', 'local_date', 'lower', 'upper', 'trim', 'days_between', 'add_minutes', 'day_of_week', 'week_start', 'month_start', '?:'];
const arbExpr = (): fc.Arbitrary<unknown> => {
  const build = (depth: number): fc.Arbitrary<unknown> => {
    if (depth <= 0) return leaf;
    const sub = fc.oneof({ weight: 2, arbitrary: leaf }, { weight: 3, arbitrary: fc.constant(null).chain(() => build(depth - 1)) });
    return fc.oneof(
      leaf,
      fc.tuple(fc.constantFrom(...INFIX_N), fc.array(sub, { minLength: 2, maxLength: 4 })).map(([op, a]) => ({ [op]: a })),
      fc.tuple(fc.constantFrom(...INFIX_2), sub, sub).map(([op, a, b]) => ({ [op]: [a, b] })),
      fc.tuple(fc.constantFrom('<', '<='), fc.array(sub, { minLength: 2, maxLength: 3 })).map(([op, a]) => ({ [op]: a })),
      sub.map((a) => ({ '-': [a] })),
      sub.map((a) => ({ '!': [a] })),
      sub.map((a) => ({ '!!': [a] })),
      fc.tuple(fc.constantFrom(...CALLS), fc.array(sub, { maxLength: 3 })).map(([op, a]) => ({ [op]: a })),
      fc.tuple(fc.constantFrom('and', 'or', '+'), sub).map(([op, a]) => ({ [op === '+' ? 'min' : op]: [a] })),
      fc.array(sub, { maxLength: 3 }),
      fc.dictionary(IDENT, sub, { minKeys: 0, maxKeys: 2, noNullPrototype: true }).filter((o) => Object.keys(o).length !== 1 || !Array.isArray(Object.values(o)[0]) && !(LOGIC_OPERATORS_V2.includes(Object.keys(o)[0]) || Object.keys(o)[0] === 'rule')),
      fc.tuple(sub, fc.dictionary(IDENT, sub, { maxKeys: 2, noNullPrototype: true }), fc.nat(5)).map(([k, m, v]) => ({ rule: [k, m, { version: v }] })),
      fc.tuple(PATH, sub).map(([p, d]) => ({ var: [p, d] })),
    );
  };
  return build(4);
};

describe('[rules] text form', () => {
  const FUEL = { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] };
  const scope = { params: ['base_km_per_day', 'rate_per_km'] };
  test('prints the spec sentence', () => assert.equal(printExpr(FUEL, scope), '(visit_km + base_km_per_day) × rate_per_km'));
  test('parses back to the same JSON', () => assert.deepEqual(parseExpr('(visit_km + base_km_per_day) * rate_per_km', scope), { ok: true, expr: FUEL }));
  test('nesting is kept, chains are flat', () => {
    assert.deepEqual(P('a + b + c'), { '+': [{ var: 'a' }, { var: 'b' }, { var: 'c' }] });
    assert.deepEqual(P('(a + b) + c'), { '+': [{ '+': [{ var: 'a' }, { var: 'b' }] }, { var: 'c' }] });
    assert.equal(printExpr(P('a + b + c')), 'a + b + c');
    assert.equal(printExpr(P('(a + b) + c')), '(a + b) + c');
    assert.equal(printExpr(P('a + (b + c)')), 'a + (b + c)');
  });
  test('errors carry a position', () => {
    const r = parseExpr('(a + ) * 2');
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.deepEqual([r.error.line, r.error.column], [1, 6]);
    assert.equal(r.error.offset, 5);
    assert.equal(perr('a +\n  * 2').line, 2);
    assert.deepEqual([perr('a +\n  * 2').line, perr('a +\n  * 2').column], [2, 3]);
    assert.equal(perr('').offset, 0);
    assert.equal(perr('a + ').offset, 4);
    assert.equal(perr('a b').offset, 2);
    assert.equal(perr('foo(1)').offset, 0);
    assert.match(perr('foo(1)').message, /Unknown function "foo"/);
    assert.equal(perr('"abc').offset, 0);
    assert.equal(perr('a # b').offset, 2);
    assert.match(perr('a < b <= c').message, /chain/);
  });
  test('precedence: or < and < not < comparisons < + − < × ÷ % < unary − < calls', () => {
    assert.deepEqual(P('a or b and c'), { or: [{ var: 'a' }, { and: [{ var: 'b' }, { var: 'c' }] }] });
    assert.deepEqual(P('not a == b'), { '!': [{ '==': [{ var: 'a' }, { var: 'b' }] }] });
    assert.deepEqual(P('a + b * c'), { '+': [{ var: 'a' }, { '*': [{ var: 'b' }, { var: 'c' }] }] });
    assert.deepEqual(P('a - b - c'), { '-': [{ '-': [{ var: 'a' }, { var: 'b' }] }, { var: 'c' }] });
    assert.deepEqual(P('-a * b'), { '*': [{ '-': [{ var: 'a' }] }, { var: 'b' }] });
    assert.deepEqual(P('a ÷ b × c'), { '*': [{ '/': [{ var: 'a' }, { var: 'b' }] }, { var: 'c' }] });
    assert.deepEqual(P('a < b < c'), { '<': [{ var: 'a' }, { var: 'b' }, { var: 'c' }] });
    assert.deepEqual(P('x in [1, 2]'), { in: [{ var: 'x' }, [1, 2]] });
  });
  test('atoms: numbers, texts, lists, records, calls, explicit var and param, dotted paths', () => {
    assert.deepEqual(P('-5'), -5);
    assert.deepEqual(P('-(5)'), { '-': [5] });
    assert.deepEqual(P('1.5e3'), 1500);
    assert.deepEqual(P('"a\\n\\u00e9"'), 'a\né');
    assert.deepEqual(P('[true, false, null]'), [true, false, null]);
    assert.deepEqual(P('a.b.0'), { var: 'a.b.0' });
    assert.deepEqual(P('var("a b")'), { var: 'a b' });
    assert.deepEqual(P('param("rate")'), { param: 'rate' });
    assert.deepEqual(P('rate', { params: ['rate'] }), { param: 'rate' });
    assert.deepEqual(P('round(x, 2)'), { round: [{ var: 'x' }, 2] });
    assert.deepEqual(P('if(a, 1, 2)'), { if: [{ var: 'a' }, 1, 2] });
    assert.deepEqual(P('rule("fuel", {km: km, free: 15}, {version: 3})'), { rule: ['fuel', { km: { var: 'km' }, free: 15 }, { version: 3 }] });
    assert.deepEqual(P('{"a b": 1}'), { 'a b': 1 });
    assert.deepEqual(P('{}'), {});
    assert.deepEqual(P('min()'), { min: [] });
    assert.deepEqual(P('truthy(a)'), { '!!': [{ var: 'a' }] });
  });
  test('names that would read as something else print in the explicit form', () => {
    assert.equal(printExpr({ var: 'rate' }, { params: ['rate'] }), 'var("rate")');
    assert.equal(printExpr({ param: 'rate' }), 'param("rate")');
    assert.equal(printExpr({ var: 'and' }), 'var("and")');
    assert.equal(printExpr({ var: 'a.-1' }), 'var("a.-1")');
    assert.equal(printExpr({ '-': [5] }), '-(5)');
    assert.equal(printExpr(-5), '-5');
    assert.equal(printExpr({ '-': [{ '-': [{ var: 'x' }] }] }), '-(-x)');
    assert.equal(printExpr({ '/': [{ var: 'a' }, { var: 'b' }] }), 'a / b');
    assert.equal(printExpr({ '*': [2, { '-': [{ var: 'x' }] }] }), '2 × -x');
  });
  test('an operator outside the allowlist, or with no text form, prints as json and does not parse', () => {
    const t = printExpr({ evil: [1] });
    assert.equal(t, '⟨json {"evil":[1]}⟩');
    assert.equal(parseExpr(t).ok, false);
    assert.match(printExpr({ '+': [1] }), /^⟨json /);
    assert.equal(printExpr({ '+': [1, { evil: [1] }] }), '1 + ⟨json {"evil":[1]}⟩');
  });
  test('an unwrapped not prints and reads back as the same unwrapped expression (spec 4.5)', () => {
    const e = { and: [{ var: 'a' }, { '!': { var: 'b' } }] };
    const t = printExpr(e);
    assert.doesNotMatch(t, /⟨json/);
    const r = parseExpr(t);
    assert.equal(r.ok, true);
    assert.deepEqual((r as { expr: unknown }).expr, e);
    // the wrapped form keeps its text form
    assert.equal(printExpr({ '!': [{ var: 'b' }] }), 'not b');
  });
  test('deep input does not throw', () => {
    let d: unknown = 1; for (let i = 0; i < 50_000; i++) d = { '!': [d] };
    assert.equal(typeof printExpr(d), 'string');
    assert.equal(parseExpr('('.repeat(50_000) + '1' + ')'.repeat(50_000)).ok, false);
  });
  test('round trip on generated expressions', () => fc.assert(fc.property(arbExpr(), (e) => {
    const t = printExpr(e);
    assert.deepEqual(P(t), e, t);
  }), { numRuns: 3000 }));
  test('round trip with params in scope', () => fc.assert(fc.property(arbExpr(), (e) => {
    const scopeP = { params: ['a', 'b', 'x', 'rate'] };
    const t = printExpr(e, scopeP);
    assert.deepEqual(P(t, scopeP), e, t);
  }), { numRuns: 1500 }));
  test('printing is stable: print(parse(print(e))) is print(e)', () => fc.assert(fc.property(arbExpr(), (e) => {
    const t = printExpr(e);
    assert.equal(printExpr(P(t)), t);
  }), { numRuns: 500 }));
});

describe('[rules] traces carry the readable text', () => {
  test('each trace node prints its sub-expression, lazily', () => {
    const e = { '*': [{ '+': [{ var: 'km' }, { param: 'free' }] }, { param: 'rate' }] };
    const r = evaluate(e, { km: 185 }, { mode: 'strict', params: { free: 15, rate: 5 }, trace: true });
    assert.deepEqual(r.nodes!.map((n) => n.text), ['km', 'free', 'km + free', 'rate', '(km + free) × rate']);
    assert.equal(JSON.parse(JSON.stringify(r.nodes!))[2].text, 'km + free');
  });
});

describe('[rules] text form under review', () => {
  test('a number the JSON cannot hold exactly is a parse error, not a silent change', () => {
    for (const t of ['1e400', '-1e400', '1e-400', '12345678901234567890', '0.1000000000000000000001', '1'.repeat(400)]) {
      const r = parseExpr(`a + ${t}`);
      assert.equal(r.ok, false, t);
      if (!r.ok) assert.equal(r.error.offset, t.startsWith('-') ? 5 : 4, t);
    }
    for (const [t, n] of [['0.10', 0.1], ['1e21', 1e21], ['9007199254740992', 9007199254740992], ['5e-324', 5e-324], ['-0', -0]] as const) {
      assert.ok(Object.is(P(t), n), t);
    }
  });
  test('var() and param() with no argument print and read back', () => {
    assert.equal(printExpr({ var: [] }), 'var()');
    assert.deepEqual(P(printExpr({ var: [] })), { var: [] });
    assert.deepEqual(P(printExpr({ param: [] })), { param: [] });
  });
  test('non-associative - / % and comparisons keep their grouping', () => {
    const [a, b, c] = [{ var: 'a' }, { var: 'b' }, { var: 'c' }];
    for (const e of [
      { '-': [{ '-': [a, b] }, c] }, { '-': [a, { '-': [b, c] }] },
      { '/': [{ '/': [a, b] }, c] }, { '/': [a, { '/': [b, c] }] }, { '/': [a, { '*': [b, c] }] }, { '*': [{ '/': [a, b] }, c] },
      { '%': [a, { '%': [b, c] }] }, { '-': [a, { '+': [b, c] }] }, { '+': [{ '-': [a, b] }, c] },
      { '-': [{ '-': [a] }] }, { '-': [-5] }, { '-': [a, -5] }, { '*': [-1, { '-': [a] }] },
      { '==': [{ '==': [a, b] }, c] }, { '<': [{ '<': [a, b] }, c] }, { '!': [{ '==': [a, b] }] }, { '==': [{ '!': [a] }, b] },
      { and: [{ or: [a, b] }, c] }, { or: [{ and: [a, b] }, c] }, { and: [{ and: [a, b] }, c] },
    ]) assert.deepEqual(P(printExpr(e)), e, printExpr(e));
    assert.equal(printExpr({ '-': [{ var: 'a' }, { '-': [{ var: 'b' }, { var: 'c' }] }] }), 'a - (b - c)');
    assert.equal(printExpr({ '/': [{ var: 'a' }, { '*': [{ var: 'b' }, { var: 'c' }] }] }), 'a / (b × c)');
  });
  test('names that clash with words, operators and params', () => {
    for (const name of ['and', 'or', 'not', 'in', 'true', 'false', 'null', 'max', 'if', 'truthy', 'ternary', 'var', 'param', 'rule', 'a.b', '$.a', '0', 'é', '']) {
      for (const params of [[], [name]]) {
        for (const e of [{ var: name }, { param: name }, { '+': [{ var: name }, 1] }]) {
          assert.deepEqual(P(printExpr(e, { params }), { params }), e, `${name} ${params} ${printExpr(e, { params })}`);
        }
      }
    }
  });

  // A wider generator: any operator of the allowlist with any arguments, any names, awkward numbers and texts.
  const OPS = [...LOGIC_OPERATORS_V2, 'rule'];
  const anyName = fc.oneof(fc.string({ maxLength: 6 }), fc.constantFrom('and', 'not', 'in', 'true', 'null', 'max', 'truthy', 'a.b', 'a.0', '$.a', '__proto__', 'é'), fc.stringMatching(/^[a-z_][a-z0-9_.]{0,8}$/));
  const num = fc.oneof(fc.integer({ min: -1000, max: 1000 }), fc.double({ noNaN: true, noDefaultInfinity: true }), fc.constantFrom(-0, 1e21, -1e21, 5e-324, 1e-7, 0.1));
  const str = fc.oneof(fc.string({ maxLength: 8 }), fc.string({ unit: 'binary', maxLength: 6 }), fc.constantFrom('"', '\\', '⟨json 1⟩', ' ', '\ud800'));
  const scopeParams = ['a', 'rate', 'and', 'a.b'];
  const wide = fc.letrec((tie) => ({
    e: fc.oneof({ depthSize: 'small' },
      num, str, fc.boolean(), fc.constant(null), anyName.map((p) => ({ var: p })), anyName.map((p) => ({ param: p })),
      fc.tuple(fc.constantFrom(...OPS), fc.array(tie('e'), { maxLength: 4 })).map(([op, a]) => ({ [op]: a })),
      fc.tuple(fc.constantFrom('-', '/', '%', '+', '*', '<', '<=', '==', 'and', 'or', 'in'), tie('e'), tie('e')).map(([op, a, b]) => ({ [op]: [a, b] })),
      tie('e').map((a) => ({ '-': [a] })),
      tie('e').map((a) => ({ '!': [a] })),
      fc.array(tie('e'), { maxLength: 3 }),
      fc.dictionary(anyName, tie('e'), { maxKeys: 3, noNullPrototype: true }),
      fc.tuple(tie('e'), fc.dictionary(anyName, tie('e'), { maxKeys: 2, noNullPrototype: true })).map(([k, m]) => ({ rule: [k, m] })),
      fc.tuple(anyName, tie('e')).map(([p, d]) => ({ var: [p, d] })),
    ),
  })).e;
  test('round trip over the whole allowlist: it reads back exactly, or it is a ⟨json⟩ fallback that does not parse', () => fc.assert(fc.property(wide, fc.boolean(), (e, inScope) => {
    const scope = inScope ? { params: scopeParams } : undefined;
    const t = printExpr(e, scope);
    const r = parseExpr(t, scope);
    if (!r.ok) {
      assert.ok(t.includes('⟨json'), `${t}: ${r.error.message}`);
      return;
    }
    assert.deepStrictEqual(r.expr, e, t);
  }), { numRuns: 4000 }));
  test('a comparison chain is a between test: three operands at most', () => {
    assert.ok(parseExpr('a <= a <= a').ok);
    assert.equal(parseExpr('a <= a <= a <= a').ok, false);
    assert.equal(parseExpr('a < a < a < a').ok, false);
  });
  test('a var or param whose name is not a text prints as the record it is and reads back the same (found by the property below: seed -1714665974, `{param:a}`)', () => {
    const scope = { params: ['rate'] };
    for (const text of ['{param:a}', '{ param : a }', '{var:a}', '{var: 5}', '{param: rate}', '{var: {param: rate}}', '{var: ["x"]}', '{param: ["x"]}', '{ var : [ "x" ] }']) {
      const r = parseExpr(text, scope);
      assert.ok(r.ok, text);
      const printed = printExpr(r.ok ? r.expr : null, scope);
      assert.ok(!printed.includes('⟨json'), `${text} printed as ${printed}`);
      assert.deepStrictEqual(P(printed, scope), r.ok ? r.expr : null, text);
    }
  });
  test('any text that parses prints and parses back to the same JSON', () => {
    const tok = fc.constantFrom('a', 'b.c', 'rate', '1', '-', '+', '*', '×', '/', '÷', '%', '(', ')', '[', ']', '{', '}', ',', ':', '"x"', 'and', 'or', 'not', 'in', '==', '<', '<=', 'max', 'if', 'truthy', 'var', 'param', 'rule', 'true', 'null', '2.5e3', '\n');
    fc.assert(fc.property(fc.array(tok, { maxLength: 20 }), (ts) => {
      const text = ts.join(' ');
      const r = parseExpr(text, { params: ['rate'] });
      if (!r.ok) return assert.ok(r.error.offset >= 0 && r.error.offset <= text.length && r.error.line >= 1 && r.error.column >= 1);
      assert.deepStrictEqual(P(printExpr(r.expr, { params: ['rate'] }), { params: ['rate'] }), r.expr, text);
    }), { numRuns: 20000 });
  });
});
