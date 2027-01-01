// Track R: exact assertions for the strict hooks (messages, return values, and the declared-input lookup).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Dec } from '../decimal.ts';
import { strictHooks } from './strict.ts';
import { POISON } from './values.ts';

type Call = [string, string, string];
const make = (inputs?: Record<string, unknown>) => {
  const calls: Call[] = [];
  const hooks = strictHooks(((c: string, m: string, p: string) => (calls.push([c, m, p]), POISON)) as never, inputs as never);
  return { calls, hooks };
};

describe('[rules] strict hooks: num, divZero and bad', () => {
  test('num converts numbers and Decs and reports nothing', () => {
    const { calls, hooks } = make();
    assert.equal((hooks.num(1.5, '/p') as Dec).toString(), '1.5');
    assert.equal((hooks.num(Dec.from('2'), '/p') as Dec).toString(), '2');
    assert.deepEqual(calls, []);
  });

  test('num names what it got', () => {
    const cases: [unknown, string][] = [
      [null, 'nothing'],
      [undefined, 'nothing'],
      [[], 'a list or record'],
      [{}, 'a list or record'],
      ['x', 'string'],
      [true, 'boolean'],
      [10n, 'bigint'],
    ];
    for (const [v, what] of cases) {
      const { calls, hooks } = make();
      assert.equal(hooks.num(v, '/q'), null);
      assert.deepEqual(calls, [['type_mismatch', `Expected a number, got ${what}.`, '/q']], String(v));
    }
  });

  test('divZero and bad', () => {
    const { calls, hooks } = make();
    assert.equal(hooks.divZero('/z'), POISON);
    assert.deepEqual(calls, [['division_by_zero', 'Division by zero.', '/z']]);
    assert.equal(hooks.bad(), POISON);
  });
});

describe('[rules] strict hooks: mismatch', () => {
  test('a number against a text, either way round, ordering or not', () => {
    for (const ordering of [false, true]) {
      for (const [a, b] of [[1, 'x'], ['x', 1], [Dec.from(2), 'x'], ['x', Dec.from(2)]] as const) {
        const { calls, hooks } = make();
        assert.equal(hooks.mismatch(a, b, '/m', ordering), true);
        assert.deepEqual(calls, [['type_mismatch', 'A number cannot be compared with a text.', '/m']]);
      }
    }
  });

  test('only an ordering comparison refuses what cannot be ordered, either side', () => {
    for (const bad of [true, {}, [], () => 1]) {
      for (const [a, b] of [[bad, 1], [1, bad], [bad, 'x'], ['x', bad], [bad, null], [null, bad]]) {
        const o = make();
        assert.equal(o.hooks.mismatch(a, b, '/o', true), true);
        assert.deepEqual(o.calls, [['type_mismatch', 'Only numbers, texts and dates can be ordered.', '/o']]);
        const e = make();
        assert.equal(e.hooks.mismatch(a, b, '/o', false), false);
        assert.deepEqual(e.calls, []);
      }
    }
  });

  test('numbers, texts and empties compare', () => {
    for (const [a, b] of [[1, 2], [Dec.from(1), 2], ['a', 'b'], [null, 1], [undefined, 'a'], [null, undefined], [1, null]]) {
      for (const ordering of [false, true]) {
        const { calls, hooks } = make();
        assert.equal(hooks.mismatch(a, b, '/c', ordering), false);
        assert.deepEqual(calls, []);
      }
    }
  });
});

describe('[rules] strict hooks: input (a declared input that is missing)', () => {
  const decl = { a: { required: true }, o: { required: false }, d: { required: true, default: { x: 1, n: null } }, s: { required: true, default: 5 } };

  test('a required input that is missing is an error with its name, at the path', () => {
    const { calls, hooks } = make(decl);
    assert.equal(hooks.input('/v', 'a', {}, false, false), POISON);
    assert.deepEqual(calls, [['missing_input', 'Missing required input "a".', '/v']]);
  });

  test('the name is trimmed and a leading "$." is dropped, only at the start', () => {
    for (const name of ['a', ' a ', '$.a', ' $.a', '$.a.b.c']) {
      const { calls, hooks } = make(decl);
      assert.equal(hooks.input('/v', name, {}, false, false), POISON, name);
      assert.deepEqual(calls, [['missing_input', 'Missing required input "a".', '/v']], name);
    }
    // "a.$.b" is the input "a", and "x$.a" (an unknown name) is left alone
    const m = make(decl);
    assert.equal(m.hooks.input('/v', 'a.$.b', {}, false, false), POISON);
    assert.equal(m.calls.length, 1);
    const u = make(decl);
    assert.equal(u.hooks.input('/v', 'x$.a', {}, false, false), undefined);
    assert.deepEqual(u.calls, []);
  });

  test('anything else hands the lookup back (undefined) without an error', () => {
    const cases: [string, unknown, boolean, boolean][] = [
      ['a', {}, true, false], // scoped
      ['a', {}, false, true], // an explicit default in the expression
      ['nope', {}, false, false], // not declared
      ['o', {}, false, false], // declared but optional
      ['a', { a: 0 }, false, false], // present (falsy but not empty)
      ['a', { a: false }, false, false],
      ['a', { a: '' }, false, false],
      ['a.b', { a: { b: 1 } }, false, false],
      ['a.b', { a: {} }, false, false], // the input is there, only the nested part is missing
      ['a.b', { a: [] }, false, false],
    ];
    for (const [name, data, scoped, hasDefault] of cases) {
      const { calls, hooks } = make(decl);
      assert.equal(hooks.input('/v', name, data, scoped, hasDefault), undefined, name);
      assert.deepEqual(calls, [], name);
    }
    // no declared inputs at all
    const none = make(undefined);
    assert.equal(none.hooks.input('/v', 'a', {}, false, false), undefined);
    assert.deepEqual(none.calls, []);
  });

  test('a null input counts as missing', () => {
    const { calls, hooks } = make(decl);
    assert.equal(hooks.input('/v', 'a', { a: null }, false, false), POISON);
    assert.equal(calls.length, 1);
  });

  test('a declared default stands for the whole input, and a nested path reads into it', () => {
    const { calls, hooks } = make(decl);
    assert.equal(hooks.input('/v', 's', {}, false, false), 5);
    assert.deepEqual(hooks.input('/v', 'd', {}, false, false), { x: 1, n: null });
    assert.equal(hooks.input('/v', 'd.x', {}, false, false), 1);
    assert.equal(hooks.input('/v', '$.d.x', {}, false, false), 1);
    assert.equal(hooks.input('/v', 'd.n', {}, false, false), null);
    assert.equal(hooks.input('/v', 'd.nope', {}, false, false), null); // undefined inside the default reads as empty
    assert.equal(hooks.input('/v', 's.deeper', {}, false, false), null);
    assert.deepEqual(calls, []);
  });

  test('a falsy default is still a default', () => {
    const { calls, hooks } = make({ z: { required: true, default: 0 }, f: { required: true, default: false } });
    assert.equal(hooks.input('/v', 'z', {}, false, false), 0);
    assert.equal(hooks.input('/v', 'f', {}, false, false), false);
    assert.deepEqual(calls, []);
  });

  test('inherited names are not declared inputs', () => {
    const { calls, hooks } = make({});
    assert.equal(hooks.input('/v', 'toString', {}, false, false), undefined);
    assert.equal(hooks.input('/v', 'constructor.x', {}, false, false), undefined);
    assert.deepEqual(calls, []);
  });
});
