// Track R: exact assertions for the value helpers: the Call pointers and charges, toPlain, texts, truthiness, loose
// equality, numeric text order and the legacy number parse.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Dec } from '../decimal.ts';
import { Call, POISON, compare, compareNumerals, isDec, looseEq, numOf, textCost, toNum, toPlain, toText, truthy } from './values.ts';

type Spy = { ticks: [number, string][]; evs: unknown[][]; weighed: unknown[] };
const spyCtx = (weight = 0): [never, Spy] => {
  const spy: Spy = { ticks: [], evs: [], weighed: [] };
  const ctx = {
    tick: (n: number, path: string) => void spy.ticks.push([n, path]),
    ev: (...a: unknown[]) => (spy.evs.push(a), 'v'),
    weigh: (v: unknown) => (spy.weighed.push(v), weight),
  };
  return [ctx as never, spy];
};
const call = (op: string, args: unknown[] = [], path = '/p', single?: boolean, ctx: never = spyCtx()[0]) => new Call(ctx, op, args, 'D', path, false, single);

describe('[rules] values: Call', () => {
  test('sub: the pointer of an argument, with ~ and / escaped, and without an index for a single value', () => {
    assert.equal(call('+').sub(0), '/p/+/0');
    assert.equal(call('+').sub(12), '/p/+/12');
    assert.equal(call('a/b').sub(1), '/p/a~1b/1');
    assert.equal(call('a~b').sub(1), '/p/a~0b/1');
    assert.equal(call('~').sub(1), '/p/~0/1');
    assert.equal(call('/').sub(1), '/p/~1/1');
    assert.equal(call('~/').sub(1), '/p/~0~1/1');
    assert.equal(call('//~~').sub(0), '/p/~1~1~0~0/0');
    assert.equal(call('x/').sub(0), '/p/x~1/0');
    assert.equal(call('+', [], '', undefined).sub(0), '/+/0'); // a call is not single unless it says so
    assert.equal(call('+', [], '/p', true).sub(0), '/p/+');
    assert.equal(call('/', [], '/p', true).sub(0), '/p/~1');
  });

  test('charge: one operation per 128 bytes of each text, list or record, reported at the call path', () => {
    const [ctx, spy] = spyCtx(300);
    const k = call('==', [], '/q', false, ctx);
    k.charge('a', { x: 1 });
    assert.deepEqual(spy.ticks, [[4, '/q']]); // 300 / 128 = 2, twice
    assert.deepEqual(spy.weighed, ['a', { x: 1 }]);
    k.charge([1]);
    assert.deepEqual(spy.ticks, [[4, '/q'], [2, '/q']]);
  });

  test('charge: numbers, booleans, null and undefined are free, and a total of 0 ticks nothing', () => {
    const [ctx, spy] = spyCtx(300);
    const k = call('==', [], '/q', false, ctx);
    k.charge(1, true, false, null, undefined);
    assert.deepEqual(spy.ticks, []);
    assert.deepEqual(spy.weighed, []);
    const [light, s2] = spyCtx(127);
    call('==', [], '/q', false, light).charge('a', [1]);
    assert.deepEqual(s2.ticks, []);
    assert.deepEqual(s2.weighed, ['a', [1]]);
    const [edge, s3] = spyCtx(128);
    call('==', [], '/q', false, edge).charge('a');
    assert.deepEqual(s3.ticks, [[1, '/q']]);
  });

  test('charge: a number is a Dec is an object (it is weighed), but not a plain number', () => {
    const [ctx, spy] = spyCtx(256);
    call('==', [], '/q', false, ctx).charge(Dec.from(1), 5);
    assert.deepEqual(spy.ticks, [[2, '/q']]);
  });

  test('tick passes its count and path; arg beyond the arguments is empty without evaluating anything', () => {
    const [ctx, spy] = spyCtx();
    const k = call('f', ['x', 'y'], '/r', false, ctx);
    k.tick();
    k.tick(5);
    assert.deepEqual(spy.ticks, [[1, '/r'], [5, '/r']]);
    assert.equal(k.arg(2), null);
    assert.equal(k.arg(7), null);
    assert.deepEqual(spy.evs, []);
    assert.equal(k.arg(1), 'v');
    assert.deepEqual(spy.evs, [['y', 'D', '/r/f/1', false]]);
    assert.equal(k.arg(0, 'other', true), 'v');
    assert.deepEqual(spy.evs[1], ['x', 'other', '/r/f/0', true]);
  });
});

describe('[rules] values: small helpers', () => {
  test('textCost and isDec', () => {
    assert.equal(textCost(''), 0);
    assert.equal(textCost('a'.repeat(127)), 0);
    assert.equal(textCost('a'.repeat(128)), 1);
    assert.equal(textCost('a'.repeat(255)), 1);
    assert.equal(textCost('a'.repeat(256)), 2);
    assert.equal(isDec(Dec.from(1)), true);
    assert.equal(isDec(1), false);
    assert.equal(isDec('1'), false);
    assert.equal(isDec(null), false);
    assert.equal(numOf(Dec.from('1.5')), 1.5);
    assert.equal(numOf(Dec.from('-20')), -20);
  });

  test('toPlain: Decs become numbers, empties null, and the shape is copied', () => {
    assert.equal(toPlain(undefined), null);
    assert.equal(toPlain(POISON), null);
    assert.equal(toPlain(null), null);
    assert.equal(toPlain(Dec.from('1.5')), 1.5);
    assert.deepEqual(toPlain([undefined, POISON, Dec.from(2), [Dec.from(3)]]), [null, null, 2, [3]]);
    assert.deepEqual(toPlain({ a: undefined, b: { c: Dec.from(4) } }), { a: null, b: { c: 4 } });
    const src = { a: [1] };
    assert.notEqual(toPlain(src), src);
    assert.notEqual((toPlain(src) as typeof src).a, src.a);
    assert.equal(toPlain('x'), 'x');
    assert.equal(toPlain(false), false);
  });

  test('toPlain: own keys named like prototype members are kept as plain data by default and dropped when asked', () => {
    const src = JSON.parse('{"__proto__":{"x":1},"constructor":2,"prototype":3,"ok":4}');
    const kept = toPlain(src) as Record<string, unknown>;
    assert.deepEqual(Object.keys(kept), ['__proto__', 'constructor', 'prototype', 'ok']);
    assert.equal(Object.getPrototypeOf(kept), Object.prototype);
    for (const k of ['__proto__', 'constructor', 'prototype']) {
      const d = Object.getOwnPropertyDescriptor(kept, k)!;
      assert.deepEqual([d.enumerable, d.writable, d.configurable], [true, true, true], k);
    }
    assert.deepEqual(Object.getOwnPropertyDescriptor(kept, '__proto__')!.value, { x: 1 });
    assert.equal(JSON.stringify(kept), '{"__proto__":{"x":1},"constructor":2,"prototype":3,"ok":4}');
    const dropped = toPlain(src, true) as Record<string, unknown>;
    assert.deepEqual(Object.keys(dropped), ['ok']);
    assert.deepEqual(Object.keys(toPlain(src, false) as object), ['__proto__', 'constructor', 'prototype', 'ok']);
    // nested records follow the same flag
    assert.deepEqual(Object.keys((toPlain({ o: src }, true) as { o: object }).o), ['ok']);
    assert.equal(Object.keys((toPlain({ o: src }) as { o: object }).o).length, 4);
    assert.deepEqual(Object.keys((toPlain([src], true) as object[])[0]), ['ok']);
  });

  test('toText: null for empty, scalars plainly, a Dec exactly, anything else as JSON', () => {
    assert.equal(toText(null), null);
    assert.equal(toText(undefined), null);
    assert.equal(toText(''), '');
    assert.equal(toText('abc'), 'abc');
    assert.equal(toText(5), '5');
    assert.equal(toText(-1.5), '-1.5');
    assert.equal(toText(true), 'true');
    assert.equal(toText(false), 'false');
    assert.equal(toText(Dec.from('12345678901234567890')), '12345678901234567890');
    assert.equal(toText(Dec.from('0.1')), '0.1');
    assert.equal(toText([1, 'a', null]), '[1,"a",null]');
    assert.equal(toText({ a: Dec.from(2) }), '{"a":2}');
  });

  test('truthy: only what JSONLogic says', () => {
    for (const v of [true, 1, -1, 'a', ' ', '0', 'false', [0], [null], {}, { a: 1 }, Dec.from(1), Dec.from('0.1'), Dec.from(-2), NaN]) assert.equal(truthy(v), true, JSON.stringify(v));
    for (const v of [false, 0, '', [], null, undefined, Dec.ZERO, Dec.from('0.0')]) assert.equal(truthy(v), false, String(v));
    for (const v of [() => 1, 10n, Symbol('s')]) assert.equal(truthy(v), false, String(typeof v));
  });

  test('looseEq: deep equality, or equal text for two scalars', () => {
    assert.equal(looseEq(1, '1'), true);
    assert.equal(looseEq(Dec.from(1), '1'), true);
    assert.equal(looseEq('1', Dec.from(1)), true);
    assert.equal(looseEq(Dec.from('1.50'), 1.5), true);
    assert.equal(looseEq(true, 'true'), true);
    assert.equal(looseEq(1, true), false);
    assert.equal(looseEq(1, 2), false);
    assert.equal(looseEq('a', 'b'), false);
    assert.equal(looseEq(null, undefined), true);
    assert.equal(looseEq(undefined, null), true);
    assert.equal(looseEq(null, ''), false);
    assert.equal(looseEq(null, 0), false);
    assert.equal(looseEq([1], '[1]'), false);
    assert.equal(looseEq('[1]', [1]), false);
    assert.equal(looseEq({ a: 1 }, '{"a":1}'), false);
    assert.equal(looseEq([1], [1]), true);
    assert.equal(looseEq([1], [Dec.from(1)]), true);
    assert.equal(looseEq({ a: [1] }, { a: [2] }), false);
    assert.equal(looseEq([1], 1), false);
    assert.equal(looseEq(1, [1]), false);
  });
});

describe('[rules] values: numeric text order', () => {
  test('compare: numbers by value when both texts are numerals, else by text; empty has no order', () => {
    assert.equal(compare(2, 10), -1);
    assert.equal(compare('2', '10'), -1);
    assert.equal(compare('a2', '1000'), 1);
    assert.equal(compare('1a', '2'), -1);
    assert.equal(compare('2', '2x'), -1);
    assert.equal(compare('2', 'x2'), -1);
    assert.equal(compare('x2', '10'), 1);
    assert.equal(compare('abc', 'abd'), -1);
    assert.equal(compare('b', 'a'), 1);
    assert.equal(compare('a', 'a'), 0);
    assert.equal(compare(null, 1), null);
    assert.equal(compare(1, undefined), null);
    assert.equal(compare('-1', '-2'), 1);
    assert.equal(compare('1.5', '1.25'), 1);
  });

  test('compareNumerals: sign, zero in every form, magnitude, fraction; any length', () => {
    const c = compareNumerals;
    assert.equal(c('1', '2'), -1);
    assert.equal(c('2', '1'), 1);
    assert.equal(c('1', '1'), 0);
    assert.equal(c('-1', '1'), -1);
    assert.equal(c('1', '-1'), 1);
    assert.equal(c('-2', '-1'), -1);
    assert.equal(c('-1', '-2'), 1);
    assert.equal(c('-10', '-9'), -1);
    assert.equal(c('-9', '-10'), 1);
    assert.equal(c('0', '-0'), 0);
    assert.equal(c('0.0', '0'), 0);
    assert.equal(c('-0.00', '0'), 0);
    assert.equal(c('0', '0.1'), -1);
    assert.equal(c('-0.1', '0'), -1);
    assert.equal(c('0', '-0.1'), 1);
    assert.equal(c('007', '7'), 0);
    assert.equal(c('0007.50', '7.5'), 0);
    assert.equal(c('10', '9'), 1);
    assert.equal(c('9', '10'), -1);
    assert.equal(c('10', '11'), -1);
    assert.equal(c('11', '10'), 1);
    assert.equal(c('1.5', '1.25'), 1);
    assert.equal(c('1.25', '1.5'), -1);
    assert.equal(c('1.5', '1.50'), 0);
    assert.equal(c('1.2', '1.20000'), 0);
    assert.equal(c('1.20001', '1.2'), 1);
    assert.equal(c('1.1', '1.2'), -1);
    assert.equal(c('-1.5', '-1.25'), -1);
    assert.equal(c('-1.25', '-1.5'), 1);
    assert.equal(c('1.05', '1.5'), -1);
    assert.equal(c('0.05', '0.5'), -1);
    assert.equal(c('9'.repeat(400), '9'.repeat(399) + '8'), 1);
    assert.equal(c('1' + '0'.repeat(400), '9'.repeat(400)), 1);
    assert.equal(c('-' + '9'.repeat(400), '-1'), -1);
    assert.equal(c('0.' + '0'.repeat(400) + '1', '0'), 1);
    assert.equal(c('0.' + '0'.repeat(400) + '1', '0.' + '0'.repeat(400) + '2'), -1);
  });

  test('toNum: numbers, numeric text (only spaces trimmed, only at the ends), booleans; the rest is null', () => {
    assert.equal(toNum('5')!.toString(), '5');
    assert.equal(toNum('  5  ')!.toString(), '5');
    assert.equal(toNum('  -2.50')!.toString(), '-2.5');
    assert.equal(toNum('5   ')!.toString(), '5');
    assert.equal(toNum('   5')!.toString(), '5');
    assert.equal(toNum(' 5')!.toString(), '5');
    assert.equal(toNum('5 ')!.toString(), '5');
    assert.equal(toNum('1 2'), null);
    assert.equal(toNum(' 1 2 '), null);
    assert.equal(toNum('\t5'), null);
    assert.equal(toNum('5\n'), null);
    assert.equal(toNum(''), null);
    assert.equal(toNum('  '), null);
    assert.equal(toNum('x'), null);
    assert.equal(toNum('1e3'), null);
    assert.equal(toNum('.5'), null);
    assert.equal(toNum('+5'), null);
    assert.equal(toNum(1.5)!.toString(), '1.5');
    assert.equal(toNum(NaN), null);
    assert.equal(toNum(Infinity), null);
    assert.equal(toNum(true)!.toString(), '1');
    assert.equal(toNum(false)!.toString(), '0');
    assert.equal(toNum(null), null);
    assert.equal(toNum(undefined), null);
    assert.equal(toNum([]), null);
    const d = Dec.from(3);
    assert.equal(toNum(d), d);
  });
});
