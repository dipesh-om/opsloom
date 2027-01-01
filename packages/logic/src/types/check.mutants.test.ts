// Mutant-killing tests for check.ts and types.ts: exact inferred types, problem messages and paths per typing law.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Problem } from '@wb/types';
import { columnRuleType, inferType, isAssignableType } from './check.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const env: Any = {
  inputs: {
    km: 'number', amount: 'currency', day: 'date', at: 'datetime', name: 'text', ok: 'boolean', mystery: 'any',
    nums: { list: 'number' }, amts: { list: 'currency' }, names: { list: 'text' },
    rec: { record: { a: 'number', b: 'currency', nested: { record: { z: 'text' } } } },
  },
  params: { rate: { type: 'currency', value: 5 }, count: 'number', plain: { type: 'text' } },
};
const T = (e: unknown, en: Any = env) => inferType(e, en);
const ty = (e: unknown, en: Any = env) => inferType(e, en).type;
const P = (message: string, path: string): Problem => ({ level: 'error', code: 'type_mismatch', message, path });
const probs = (e: unknown, en: Any = env) => inferType(e, en).problems;
const paths = (e: unknown, en: Any = env) => probs(e, en).map((p) => p.path);
const V = (n: string) => ({ var: n });
const BAD = { '+': [1, 'x'] }; // one problem, at its own path

describe('[rules] [types] columnRuleType', () => {
  test('every column type', () => {
    const m: Record<string, unknown> = {
      currency: 'currency', number: 'number', autonumber: 'number', auto_number: 'number', date: 'date', datetime: 'datetime',
      created_at: 'datetime', updated_at: 'datetime', checkbox: 'boolean', text: 'text', long_text: 'text', email: 'text', url: 'text',
      phone: 'text', single_select: 'text', multi_select: { list: 'text' }, attachment: 'any', '': 'any', other: 'any',
    };
    for (const [k, v] of Object.entries(m)) assert.deepEqual(columnRuleType(k as Any), v, k);
  });
});

describe('[rules] [types] isAssignableType matrix', () => {
  const prims = ['number', 'currency', 'text', 'boolean', 'date', 'datetime'] as const;
  test('any fits both ways; null fits everything as a source only', () => {
    for (const p of prims) {
      assert.equal(isAssignableType('any', p), true);
      assert.equal(isAssignableType(p, 'any'), true);
      assert.equal(isAssignableType('null', p), true);
      assert.equal(isAssignableType(p, 'null'), false);
    }
    assert.equal(isAssignableType('null', 'null'), true);
    assert.equal(isAssignableType('any', 'null'), true);
    assert.equal(isAssignableType('null', 'any'), true);
    assert.equal(isAssignableType('any', 'any'), true);
    assert.equal(isAssignableType({ list: 'text' }, 'null'), false);
    assert.equal(isAssignableType({ record: {} }, 'null'), false);
    assert.equal(isAssignableType('null', { list: 'text' }), true);
    assert.equal(isAssignableType('null', { record: { a: 'text' } }), true);
    assert.equal(isAssignableType({ list: 'text' }, 'any'), true);
    assert.equal(isAssignableType('any', { record: {} }), true);
  });
  test('primitives only equal themselves', () => {
    for (const a of prims) for (const b of prims) assert.equal(isAssignableType(a, b), a === b, `${a}->${b}`);
  });
  test('a primitive never fits a list or record and vice versa', () => {
    for (const p of prims) {
      assert.equal(isAssignableType(p, { list: p }), false);
      assert.equal(isAssignableType({ list: p }, p), false);
      assert.equal(isAssignableType(p, { record: {} }), false);
      assert.equal(isAssignableType({ record: {} }, p), false);
    }
  });
  test('lists compare their elements, lists and records never mix', () => {
    assert.equal(isAssignableType({ list: 'text' }, { list: 'text' }), true);
    assert.equal(isAssignableType({ list: 'text' }, { list: 'number' }), false);
    assert.equal(isAssignableType({ list: 'number' }, { list: 'currency' }), false);
    assert.equal(isAssignableType({ list: { list: 'text' } } as Any, { list: { list: 'text' } } as Any), true);
    assert.equal(isAssignableType({ list: { list: 'text' } } as Any, { list: { list: 'number' } } as Any), false);
    assert.equal(isAssignableType({ list: 'text' }, { record: {} }), false);
    assert.equal(isAssignableType({ record: {} }, { list: 'text' }), false);
  });
  test('records: every wanted field must be present and fit; extra fields are fine', () => {
    assert.equal(isAssignableType({ record: {} }, { record: {} }), true);
    assert.equal(isAssignableType({ record: { a: 'text' } }, { record: {} }), true);
    assert.equal(isAssignableType({ record: { a: 'text', b: 'number' } }, { record: { a: 'text' } }), true);
    assert.equal(isAssignableType({ record: {} }, { record: { a: 'text' } }), false);
    assert.equal(isAssignableType({ record: { a: 'number' } }, { record: { a: 'text' } }), false);
    assert.equal(isAssignableType({ record: { b: 'text' } }, { record: { a: 'text' } }), false);
    assert.equal(isAssignableType({ record: { a: 'text', b: 'number' } }, { record: { a: 'text', b: 'currency' } }), false);
    assert.equal(isAssignableType({ record: { a: 'text', b: 'number' } }, { record: { a: 'number', b: 'number' } }), false);
    assert.equal(isAssignableType({ record: { a: { record: { z: 'text' } } } } as Any, { record: { a: { record: { z: 'text' } } } } as Any), true);
    assert.equal(isAssignableType({ record: { a: { record: { z: 'text' } } } } as Any, { record: { a: { record: { z: 'number' } } } } as Any), false);
  });
  test('a field inherited from Object.prototype is not a field', () => {
    assert.equal(isAssignableType({ record: {} }, { record: { toString: 'text' } } as never), false);
    assert.equal(isAssignableType({ record: {} }, { record: { constructor: 'text' } } as never), false);
  });
});

describe('[rules] [types] literals and the empty value', () => {
  test('scalar literals', () => {
    assert.equal(ty(1), 'number');
    assert.equal(ty('x'), 'text');
    assert.equal(ty(true), 'boolean');
    assert.equal(ty(false), 'boolean');
    assert.equal(ty(null), 'null');
    assert.equal(ty(undefined), 'null');
    assert.equal(ty(Symbol('s')), 'any');
    assert.equal(ty(() => 1), 'any');
    assert.deepEqual(probs(1), []);
  });
  test('array literals', () => {
    assert.deepEqual(ty([]), 'any');
    assert.deepEqual(ty([1, 2]), { list: 'number' });
    assert.deepEqual(ty(['a']), { list: 'text' });
    assert.deepEqual(ty([true, false]), { list: 'boolean' });
    assert.deepEqual(ty([null]), 'any');
    assert.deepEqual(ty([null, 1]), { list: 'number' });
    assert.deepEqual(ty([V('mystery')]), 'any');
    assert.deepEqual(ty([V('amount'), 5]), { list: 'currency' });
    assert.deepEqual(ty([[1], [2]]), { list: { list: 'number' } });
  });
  test('array literal items must agree: message and path point at the array', () => {
    assert.deepEqual(T([1, 'a']), { type: 'any', problems: [P('List items need the same kind of value, got number and text.', '')] });
    assert.deepEqual(paths({ '+': [[1, 'a']] }), ['/+/0']);
    assert.deepEqual(paths({ '+': [1, [true, 2]] }), ['/+/1']);
    assert.deepEqual(probs([V('km'), V('amount')]), [P('List items need the same kind of value, got number and currency.', '')]);
  });
  test('object literal records are data, never judged', () => {
    assert.deepEqual(ty({}), { record: {} });
    assert.deepEqual(ty({ a: 1, b: 'x' }), { record: { a: 'number', b: 'text' } });
    assert.deepEqual(ty({ a: true, b: [1, 2], c: { d: 'x' } }), { record: { a: 'boolean', b: { list: 'number' }, c: { record: { d: 'text' } } } });
    assert.equal(ty({ a: null, b: 1 }), 'any');
    assert.equal(ty({ a: [], b: 1 }), 'any');
    assert.deepEqual(probs({ a: 1, b: BAD }), []);
  });
});

describe('[rules] [types] var', () => {
  test('inputs, unknown inputs, empty and $ paths', () => {
    assert.equal(ty(V('km')), 'number');
    assert.equal(ty(V('amount')), 'currency');
    assert.equal(ty(V('nope')), 'any');
    assert.equal(ty(V('')), 'any');
    assert.equal(ty(V('  ')), 'any');
    assert.equal(ty(V('$')), 'any');
    assert.equal(ty(V(' km ')), 'number');
    assert.equal(ty(V('$.km')), 'number');
    assert.equal(ty({ var: ['km'] }), 'number');
    assert.equal(ty({ var: [1] }), 'any');
    assert.equal(ty({ var: 5 }), 'any');
    assert.equal(ty({ var: ['toString'] }), 'any');
  });
  test('nested paths: records, lists, text length', () => {
    assert.equal(ty(V('rec.a')), 'number');
    assert.equal(ty(V('rec.b')), 'currency');
    assert.equal(ty(V('rec.nested.z')), 'text');
    assert.equal(ty(V('$.rec.nested.z')), 'text');
    assert.equal(ty(V('rec.missing')), 'any');
    assert.equal(ty(V('rec.toString')), 'any');
    assert.equal(ty(V('rec.a.x')), 'any');
    assert.equal(ty(V('nums.length')), 'number');
    assert.equal(ty(V('nums.0')), 'number');
    assert.equal(ty(V('nums.12')), 'number');
    assert.equal(ty(V('nums.-1')), 'number');
    assert.equal(ty(V('nums.+2')), 'number');
    assert.equal(ty(V('nums.x')), 'any');
    assert.equal(ty(V('nums.1x')), 'any');
    assert.equal(ty(V('nums.')), 'any');
    assert.equal(ty(V('amts.0')), 'currency');
    assert.equal(ty(V('name.length')), 'number');
    assert.equal(ty(V('name.other')), 'any');
    assert.equal(ty(V('km.length')), 'any');
    assert.equal(ty(V('mystery.length')), 'any');
    assert.equal(ty(V('toString.length')), 'any');
  });
  test('inside a list operator the root is the element', () => {
    assert.deepEqual(ty({ map: [V('nums'), V('$')] }), { list: 'number' });
    assert.deepEqual(ty({ map: [V('nums'), V('')] }), { list: 'number' });
    assert.deepEqual(ty({ map: [V('nums'), V(' ')] }), { list: 'number' });
    const en = { inputs: { rs: { list: { record: { a: 'currency' } } } }, params: {} };
    assert.deepEqual(ty({ map: [V('rs'), V('a')] }, en), { list: 'currency' });
    assert.deepEqual(ty({ map: [V('rs'), V('$.a')] }, en), { list: 'currency' });
    assert.deepEqual(ty({ map: [V('rs'), V('zz')] }, en), 'any');
  });
  test('the default must fit the value: message, path and the escape hatches', () => {
    assert.deepEqual(T({ var: ['km', 'x'] }), { type: 'number', problems: [P('The default is text but the value is number.', '/var/1')] });
    assert.deepEqual(probs({ var: ['km', 5] }), []);
    assert.deepEqual(probs({ var: ['km', null] }), []);
    assert.deepEqual(probs({ var: ['amount', 5] }), [], 'a number literal default fits a currency');
    assert.deepEqual(probs({ var: ['km', 5, 6] }), []);
    assert.deepEqual(probs({ var: ['name', 5] }), [P('The default is number but the value is text.', '/var/1')]);
    assert.deepEqual(probs({ var: ['day', '2026-04-01'] }), [], 'a date spelled as text');
    assert.deepEqual(probs({ var: ['day', 'soon'] }), [P('The default is text but the value is date.', '/var/1')]);
    assert.deepEqual(probs({ var: ['at', '2026-04-01T10:00:00Z'] }), []);
    assert.deepEqual(probs({ var: ['nums', ['a']] }), [P('The default is list of text but the value is list of number.', '/var/1')]);
    assert.deepEqual(probs({ var: ['nums', [1]] }), []);
    assert.deepEqual(probs({ var: ['mystery', 'x'] }), []);
    assert.deepEqual(probs({ var: ['nope', 'x'] }), []);
    assert.deepEqual(probs({ var: ['rec', { a: 1 }] }), [P('The default is record but the value is record.', '/var/1')]);
    assert.deepEqual(probs({ var: ['ok', 1] }), [P('The default is number but the value is boolean.', '/var/1')]);
    assert.deepEqual(probs({ var: ['ok', true] }), []);
    assert.deepEqual(probs({ var: ['amount', 'x'] }), [P('The default is text but the value is currency.', '/var/1')]);
    assert.deepEqual(probs({ var: ['km', BAD] }), [], 'a default is data: its operators are never judged');
  });
  test('a non-text name is itself inferred and checked', () => {
    assert.deepEqual(probs({ var: [BAD] }), [P('Operands of "+" need the same kind of value, got number and text.', '/var/0')]);
  });
});

describe('[rules] [types] param', () => {
  test('declared object, bare type, unknown, non-text', () => {
    assert.equal(ty({ param: 'rate' }), 'currency');
    assert.equal(ty({ param: 'count' }), 'number');
    assert.equal(ty({ param: 'plain' }), 'text');
    assert.equal(ty({ param: 'nope' }), 'any');
    assert.equal(ty({ param: 'toString' }), 'any');
    assert.equal(ty({ param: ['rate'] }), 'currency');
    assert.equal(ty({ param: 3 }), 'any');
    assert.equal(ty({ param: [] }), 'any');
    assert.deepEqual(ty({ param: 'l' }, { inputs: {}, params: { l: { list: 'text' } } }), { list: 'text' });
    assert.deepEqual(ty({ param: 'r' }, { inputs: {}, params: { r: { record: { a: 'text' } } } }), { record: { a: 'text' } });
  });
});

describe('[rules] [types] arithmetic', () => {
  test('result kinds', () => {
    assert.equal(ty({ '+': [V('km'), V('km')] }), 'number');
    assert.equal(ty({ '+': [V('amount'), V('amount')] }), 'currency');
    assert.equal(ty({ '-': [V('amount'), 1] }), 'currency');
    assert.equal(ty({ '-': [1, V('amount')] }), 'currency');
    assert.equal(ty({ '%': [V('km'), 2] }), 'number');
    assert.equal(ty({ min: [V('amount'), 0, 1] }), 'currency');
    assert.equal(ty({ max: [1, 2] }), 'number');
    assert.equal(ty({ '+': [1, 2] }), 'number');
    assert.equal(ty({ '+': [] }), 'any');
    assert.equal(ty({ '+': [null] }), 'number');
    assert.equal(ty({ '+': [null, null] }), 'number');
    assert.equal(ty({ '+': [null, V('amount')] }), 'currency');
    assert.equal(ty({ '+': V('km') }), 'number');
    assert.equal(ty({ '+': [V('mystery'), V('km')] }), 'any');
    assert.deepEqual(probs({ '+': [] }), []);
  });
  test('currency and a bare number literal in either order, several literals', () => {
    assert.equal(ty({ '+': [5, V('amount')] }), 'currency');
    assert.equal(ty({ '+': [5, 6, V('amount')] }), 'currency');
    assert.equal(ty({ '+': [V('amount'), 5, 6] }), 'currency');
    assert.deepEqual(probs({ '+': [5, V('amount')] }), []);
    assert.equal(ty({ '+': [V('km'), 5] }), 'number');
    assert.deepEqual(probs({ '+': [V('amount'), V('km')] }), [P('Operands of "+" need the same kind of value, got currency and number.', '')]);
    assert.deepEqual(probs({ '-': [V('km'), V('amount')] }), [P('Operands of "-" need the same kind of value, got number and currency.', '')]);
    assert.deepEqual(probs({ '%': [V('km'), V('amount')] }), [P('Operands of "%" need the same kind of value, got number and currency.', '')]);
    assert.deepEqual(probs({ min: [V('km'), V('amount')] }), [P('Operands of "min" need the same kind of value, got number and currency.', '')]);
    assert.deepEqual(probs({ max: [V('km'), V('amount')] }), [P('Operands of "max" need the same kind of value, got number and currency.', '')]);
  });
  test('a computed number never adopts: it is no literal', () => {
    assert.deepEqual(probs({ '+': [V('amount'), { '+': [1, 2] }] }), [P('Operands of "+" need the same kind of value, got currency and number.', '')]);
    assert.deepEqual(probs({ '+': [{ '+': [1, 2] }, V('amount')] }), [P('Operands of "+" need the same kind of value, got number and currency.', '')]);
    assert.deepEqual(probs({ '+': [V('amount'), { param: 'count' }] }), [P('Operands of "+" need the same kind of value, got currency and number.', '')]);
    assert.deepEqual(probs({ '+': [{ param: 'count' }, V('amount')] }), [P('Operands of "+" need the same kind of value, got number and currency.', '')]);
  });
  test('non-numeric operands', () => {
    assert.deepEqual(T({ '+': ['a', 'b'] }), { type: 'any', problems: [P('Operands of "+" need numbers or currency, got text.', '')] });
    assert.deepEqual(probs({ '+': [V('ok'), V('ok')] }), [P('Operands of "+" need numbers or currency, got boolean.', '')]);
    assert.deepEqual(probs({ '+': [V('day'), 1] }), [P('Operands of "+" need the same kind of value, got date and number.', '')]);
    assert.deepEqual(probs({ '+': [V('nums'), V('nums')] }), [P('Operands of "+" need numbers or currency, got list of number.', '')]);
    assert.deepEqual(probs({ '+': [V('rec'), V('rec')] }), [P('Operands of "+" need numbers or currency, got record.', '')]);
    assert.deepEqual(probs({ '+': [[[1]], [[1]]] }), [P('Operands of "+" need numbers or currency, got list of list of number.', '')]);
  });
  test('error paths nest and carry the operator path', () => {
    assert.deepEqual(probs({ '+': [1, { '-': [V('km'), V('amount')] }] }), [P('Operands of "-" need the same kind of value, got number and currency.', '/+/1')]);
    assert.deepEqual(probs({ '-': { '+': [V('km'), V('amount')] } }), [P('Operands of "+" need the same kind of value, got number and currency.', '/-')]);
  });
  test('any beside typed operands: typed ones must still agree, literals are not judged', () => {
    assert.deepEqual(T({ '+': [V('amount'), V('km'), V('mystery')] }), { type: 'any', problems: [P('Operands of "+" need the same kind of value, got currency and number.', '')] });
    assert.deepEqual(probs({ '+': [V('amount'), V('amount'), V('mystery')] }), []);
    assert.deepEqual(probs({ '+': [V('amount'), 'x', V('mystery')] }), []);
    assert.deepEqual(probs({ '+': [V('amount'), V('mystery')] }), []);
    assert.deepEqual(probs({ '+': [V('amount'), null, V('mystery')] }), []);
    assert.deepEqual(probs({ '+': [V('km'), null, V('mystery'), V('amount')] }), [P('Operands of "+" need the same kind of value, got number and currency.', '')]);
    assert.deepEqual(probs({ '+': [V('km'), 5, V('mystery'), V('amount')] }), [P('Operands of "+" need the same kind of value, got number and currency.', '')]);
  });
});

describe('[rules] [types] multiplication and division', () => {
  test('* table', () => {
    assert.equal(ty({ '*': [V('km'), V('km')] }), 'number');
    assert.equal(ty({ '*': [V('km'), V('amount')] }), 'currency');
    assert.equal(ty({ '*': [V('amount'), 2] }), 'currency');
    assert.equal(ty({ '*': [2, 3] }), 'number');
    assert.equal(ty({ '*': [] }), 'number');
    assert.equal(ty({ '*': [null] }), 'number');
    assert.equal(ty({ '*': [null, V('amount')] }), 'currency');
    assert.equal(ty({ '*': [V('km'), V('mystery')] }), 'any');
    assert.deepEqual(probs({ '*': [V('km'), V('mystery')] }), []);
    assert.deepEqual(T({ '*': [V('km'), 'x'] }), { type: 'any', problems: [P('"*" needs numbers or currency, got text.', '')] });
    assert.deepEqual(probs({ '*': [V('km'), V('nums')] }), [P('"*" needs numbers or currency, got list of number.', '')]);
    assert.deepEqual(probs({ '*': [V('ok')] }), [P('"*" needs numbers or currency, got boolean.', '')]);
  });
  test('currency times currency', () => {
    assert.deepEqual(T({ '*': [V('amount'), V('amount')] }), { type: 'any', problems: [P('Currency times currency is not allowed.', '')] });
    assert.deepEqual(T({ '*': [V('amount'), { param: 'rate' }, V('mystery')] }), { type: 'any', problems: [P('Currency times currency is not allowed.', '')] });
    assert.deepEqual(probs({ '*': [V('amount'), V('mystery')] }), []);
    assert.deepEqual(probs({ '*': [V('amount'), V('km'), V('amount')] }), [P('Currency times currency is not allowed.', '')]);
    assert.deepEqual(probs({ '*': { '*': [V('amount'), V('amount')] } }), [P('Currency times currency is not allowed.', '/*')]);
  });
  test('/ table', () => {
    assert.equal(ty({ '/': [V('km'), V('km')] }), 'number');
    assert.equal(ty({ '/': [V('amount'), V('km')] }), 'currency');
    assert.equal(ty({ '/': [V('amount'), 2] }), 'currency');
    assert.equal(ty({ '/': [V('amount'), V('amount')] }), 'number');
    assert.equal(ty({ '/': [null, V('km')] }), 'number');
    assert.equal(ty({ '/': [V('km'), null] }), 'number');
    assert.equal(ty({ '/': [null, null] }), 'number');
    assert.equal(ty({ '/': [V('amount'), null] }), 'currency');
    assert.equal(ty({ '/': [V('km')] }), 'any');
    assert.equal(ty({ '/': [] }), 'any');
    assert.equal(ty({ '/': [V('mystery'), V('km')] }), 'any');
    assert.equal(ty({ '/': [V('km'), V('mystery')] }), 'any');
    assert.deepEqual(probs({ '/': [V('km'), V('mystery')] }), []);
    assert.deepEqual(probs({ '/': ['a', V('mystery')] }), []);
    assert.deepEqual(probs({ '/': [V('km')] }), []);
    assert.deepEqual(T({ '/': ['a', 1] }), { type: 'any', problems: [P('"/" needs numbers or currency.', '')] });
    assert.deepEqual(probs({ '/': [1, 'a'] }), [P('"/" needs numbers or currency.', '')]);
    assert.deepEqual(T({ '/': [V('km'), V('amount')] }), { type: 'any', problems: [P('A number cannot be divided by currency.', '')] });
    assert.deepEqual(probs({ '/': [null, V('amount')] }), [P('A number cannot be divided by currency.', '')]);
    assert.deepEqual(probs({ '/': { '/': ['a', 1] } }), [P('"/" needs numbers or currency.', '/~1')]);
  });
});

describe('[rules] [types] abs, round, floor, ceil', () => {
  for (const op of ['abs', 'round', 'floor', 'ceil']) {
    test(op, () => {
      assert.equal(ty({ [op]: [V('km')] }), 'number');
      assert.equal(ty({ [op]: [V('amount')] }), 'currency');
      assert.equal(ty({ [op]: V('amount') }), 'currency');
      assert.equal(ty({ [op]: [V('amount'), 2] }), 'currency');
      assert.equal(ty({ [op]: [V('amount'), V('km')] }), 'currency');
      assert.equal(ty({ [op]: [] }), 'any');
      assert.equal(ty({ [op]: [V('mystery')] }), 'any');
      assert.equal(ty({ [op]: [null] }), 'number');
      assert.deepEqual(probs({ [op]: [] }), []);
      assert.deepEqual(probs({ [op]: [V('amount'), V('mystery')] }), []);
      assert.deepEqual(probs({ [op]: [V('amount'), null] }), []);
      assert.deepEqual(probs({ [op]: ['x'] }), [P(`"${op}" needs a number or currency, got text.`, `/${op}/0`)]);
      assert.deepEqual(probs({ [op]: 'x' }), [P(`"${op}" needs a number or currency, got text.`, `/${op}`)]);
      assert.equal(ty({ [op]: ['x'] }), 'any');
      assert.deepEqual(T({ [op]: [V('amount'), 'x'] }), { type: 'currency', problems: [P('Decimal places must be a number, got text.', `/${op}/1`)] });
      assert.deepEqual(probs({ [op]: [V('amount'), V('amount')] }), [P('Decimal places must be a number, got currency.', `/${op}/1`)]);
      assert.deepEqual(paths({ [op]: [V('ok'), V('ok')] }), [`/${op}/1`, `/${op}/0`]);
      assert.deepEqual(probs({ [op]: [V('nums')] }), [P(`"${op}" needs a number or currency, got list of number.`, `/${op}/0`)]);
    });
  }
});

describe('[rules] [types] comparisons', () => {
  for (const op of ['==', '===', '!=', '!==', '<', '<=', '>', '>=']) {
    test(op, () => {
      assert.equal(ty({ [op]: [V('km'), V('km')] }), 'boolean');
      assert.deepEqual(probs({ [op]: [V('km'), V('km')] }), []);
      assert.deepEqual(probs({ [op]: [V('amount'), 0] }), []);
      assert.deepEqual(probs({ [op]: [V('name'), 'x'] }), []);
      assert.deepEqual(probs({ [op]: [V('km'), null] }), []);
      assert.deepEqual(probs({ [op]: [V('km'), V('mystery')] }), []);
      assert.deepEqual(probs({ [op]: [V('day'), '2026-04-01'] }), []);
      assert.deepEqual(probs({ [op]: ['2026-04-01', V('day')] }), []);
      assert.deepEqual(probs({ [op]: [V('at'), '2026-04-01T10:00:00Z'] }), []);
      assert.deepEqual(probs({ [op]: [V('day'), 'soon'] }), [P('Compared values need the same kind of value, got date and text.', '')]);
      assert.deepEqual(probs({ [op]: ['soon', V('day')] }), [P('Compared values need the same kind of value, got date and text.', '')]);
      assert.deepEqual(probs({ [op]: [V('km'), V('amount')] }), [P('Compared values need the same kind of value, got number and currency.', '')]);
      assert.deepEqual(T({ [op]: [V('km'), 'x'] }), { type: 'boolean', problems: [P('Compared values need the same kind of value, got number and text.', '')] });
    });
  }
  test('a text literal date applies only to a date kind, and only to the right grammar', () => {
    assert.deepEqual(probs({ '>=': [V('day'), '2026-04-01T10:00:00Z'] }), [P('Compared values need the same kind of value, got date and text.', '')]);
    assert.deepEqual(probs({ '>=': [V('at'), '2026-04-01'] }), [P('Compared values need the same kind of value, got datetime and text.', '')]);
    assert.deepEqual(probs({ '>=': [V('day'), '2026-02-30'] }), [P('Compared values need the same kind of value, got date and text.', '')]);
    assert.deepEqual(probs({ '>=': [V('name'), '2026-04-01'] }), []);
    assert.deepEqual(probs({ '>=': [V('km'), '2026-04-01'] }), [P('Compared values need the same kind of value, got number and text.', '')]);
    assert.deepEqual(probs({ '>=': [{ cat: ['2026-04-01'] }, V('day')] }), [P('Compared values need the same kind of value, got text and date.', '')]);
    assert.deepEqual(probs({ '>=': [V('name'), V('day')] }), [P('Compared values need the same kind of value, got text and date.', '')]);
  });
  test('currency against a number literal, but not number input against currency', () => {
    assert.deepEqual(probs({ '<': [V('amount'), 5] }), []);
    assert.deepEqual(probs({ '<': [5, V('amount')] }), []);
    assert.deepEqual(probs({ '<': [V('km'), V('amount')] }), [P('Compared values need the same kind of value, got number and currency.', '')]);
  });
  test('lists and records compare by structure', () => {
    assert.deepEqual(probs({ '==': [V('nums'), V('nums')] }), []);
    assert.deepEqual(probs({ '==': [V('nums'), V('names')] }), [P('Compared values need the same kind of value, got list of number and list of text.', '')]);
    assert.deepEqual(probs({ '==': [V('rec'), V('km')] }), [P('Compared values need the same kind of value, got record and number.', '')]);
  });
  test('three operands and nested comparison paths', () => {
    assert.deepEqual(probs({ '<': [1, V('km'), V('amount')] }), [P('Compared values need the same kind of value, got number and currency.', '')]);
    assert.deepEqual(probs({ and: [{ '<': [V('km'), 'x'] }] }), [P('Compared values need the same kind of value, got number and text.', '/and/0')]);
    assert.deepEqual(probs({ '==': [null, null] }), []);
    assert.equal(ty({ '==': [null, null] }), 'boolean');
  });
});

describe('[rules] [types] if, ?:, coalesce, and/or, !, in', () => {
  for (const op of ['if', '?:']) {
    test(`${op} branches`, () => {
      assert.equal(ty({ [op]: [true, V('km'), V('km')] }), 'number');
      assert.equal(ty({ [op]: [true, V('amount'), 0] }), 'currency');
      assert.equal(ty({ [op]: [true, 0, V('amount')] }), 'currency');
      assert.equal(ty({ [op]: [true, 'a', 'b'] }), 'text');
      assert.equal(ty({ [op]: [true, V('km')] }), 'number', 'a lone then-branch');
      assert.equal(ty({ [op]: [true, null, V('km')] }), 'number');
      assert.equal(ty({ [op]: [true, V('mystery'), V('km')] }), 'any');
      assert.equal(ty({ [op]: [true, null, null] }), 'null');
      assert.deepEqual(T({ [op]: [true, V('km'), 'x'] }), { type: 'any', problems: [P('The branches of "if" need the same kind of value, got number and text.', '')] });
      assert.deepEqual(probs({ [op]: [true, V('km'), V('ok'), 'x', V('amount')] }), [P('The branches of "if" need the same kind of value, got number and text.', '')]);
      assert.deepEqual(paths({ [op]: [BAD, V('km'), V('km')] }), [`/${op}/0`]);
    });
  }
  test('branch selection: the conditions are never branches', () => {
    assert.equal(ty({ if: ['c', true, 'd', false, true] }), 'boolean');
    assert.deepEqual(probs({ if: ['c', true, 'd', false, true] }), []);
    assert.equal(ty({ if: [1, 'a', 2, 'b'] }), 'text', 'even length: no final else');
    assert.equal(ty({ if: [1, 'a', 2, 'b', 'c'] }), 'text');
    assert.deepEqual(probs({ if: [1, 'a', 2, 'b', 3] }), [P('The branches of "if" need the same kind of value, got text and number.', '')]);
    assert.deepEqual(probs({ if: [1, 'a', 'x', 'b'] }), []);
    assert.equal(ty({ if: [] }), 'null');
    assert.equal(ty({ if: [V('km')] }), 'number', 'a single argument is its own branch');
    assert.equal(ty({ if: [V('km'), V('amount')] }), 'currency');
    assert.equal(ty({ if: V('km') }), 'number');
  });
  test('coalesce', () => {
    assert.equal(ty({ coalesce: [V('km'), 0] }), 'number');
    assert.equal(ty({ coalesce: [V('amount'), 0] }), 'currency');
    assert.equal(ty({ coalesce: [null, V('amount')] }), 'currency');
    assert.equal(ty({ coalesce: [null, null] }), 'null');
    assert.equal(ty({ coalesce: [] }), 'null');
    assert.equal(ty({ coalesce: [V('mystery'), V('km')] }), 'any');
    assert.deepEqual(T({ coalesce: [V('km'), 'x'] }), { type: 'any', problems: [P('The values of "coalesce" need the same kind of value, got number and text.', '')] });
  });
  test('and/or are boolean only when every operand is boolean', () => {
    for (const op of ['and', 'or']) {
      assert.equal(ty({ [op]: [true, V('ok')] }), 'boolean');
      assert.equal(ty({ [op]: [{ '>': [V('km'), 1] }] }), 'boolean');
      assert.equal(ty({ [op]: [true, 1] }), 'any');
      assert.equal(ty({ [op]: [1, true] }), 'any');
      assert.equal(ty({ [op]: [V('mystery')] }), 'any');
      assert.equal(ty({ [op]: [] }), 'any');
      assert.equal(ty({ [op]: [null] }), 'any');
      assert.deepEqual(paths({ [op]: [BAD, true] }), [`/${op}/0`]);
    }
  });
  test('!, !!, in are boolean and check their operands', () => {
    assert.equal(ty({ '!': [V('km')] }), 'boolean');
    assert.equal(ty({ '!!': V('km') }), 'boolean');
    assert.equal(ty({ in: ['a', V('names')] }), 'boolean');
    assert.deepEqual(paths({ '!': BAD }), ['/!']);
    assert.deepEqual(paths({ '!!': [BAD] }), ['/!!/0']);
    assert.deepEqual(paths({ in: [1, BAD] }), ['/in/1']);
  });
});

describe('[rules] [types] text and misc operators', () => {
  test('result types and operand checking', () => {
    for (const op of ['cat', 'substr', 'lower', 'upper', 'trim']) {
      assert.equal(ty({ [op]: ['a', 1] }), 'text', op);
      assert.equal(ty({ [op]: 'a' }), 'text', op);
      assert.deepEqual(paths({ [op]: ['a', BAD] }), [`/${op}/1`], op);
    }
    assert.equal(ty({ length: [V('names')] }), 'number');
    assert.deepEqual(paths({ length: BAD }), ['/length']);
    assert.deepEqual(ty({ missing: ['a'] }), { list: 'text' });
    assert.deepEqual(ty({ missing_some: [1, ['a']] }), { list: 'text' });
    assert.deepEqual(paths({ missing: [BAD] }), ['/missing/0']);
    assert.deepEqual(paths({ missing_some: [1, BAD] }), ['/missing_some/1']);
  });
  test('unknown operators are any but their operands are checked', () => {
    assert.equal(ty({ whatever: [1, 2] }), 'any');
    assert.deepEqual(paths({ whatever: [1, BAD] }), ['/whatever/1']);
    assert.deepEqual(paths({ whatever: BAD }), ['/whatever']);
  });
  test('merge', () => {
    assert.deepEqual(ty({ merge: [V('nums'), V('nums')] }), { list: 'number' });
    assert.deepEqual(ty({ merge: [V('nums')] }), { list: 'number' });
    assert.deepEqual(ty({ merge: [[1], [2]] }), { list: 'number' });
    assert.equal(ty({ merge: [] }), 'any');
    assert.equal(ty({ merge: [V('nums'), 1] }), 'any');
    assert.equal(ty({ merge: [1, V('nums')] }), 'any');
    assert.equal(ty({ merge: [V('nums'), V('mystery')] }), 'any');
    assert.deepEqual(probs({ merge: [V('nums'), 1] }), []);
    assert.deepEqual(T({ merge: [V('nums'), V('names')] }), { type: 'any', problems: [P('Merged lists need the same kind of value, got number and text.', '')] });
    assert.deepEqual(probs({ merge: [V('nums'), V('amts')] }), [P('Merged lists need the same kind of value, got number and currency.', '')]);
    assert.deepEqual(probs({ merge: [V('amts'), V('amts')] }), []);
  });
});

describe('[rules] [types] date operators', () => {
  test('result types', () => {
    assert.equal(ty({ add_days: [V('day'), 1] }), 'date');
    assert.equal(ty({ add_minutes: [V('at'), 5] }), 'datetime');
    assert.equal(ty({ days_between: [V('day'), V('day')] }), 'number');
    assert.equal(ty({ local_date: [V('at'), 'Asia/Kolkata'] }), 'date');
    assert.equal(ty({ day_of_week: [V('day')] }), 'number');
    assert.equal(ty({ week_start: [V('day')] }), 'date');
    assert.equal(ty({ month_start: [V('day')] }), 'date');
    assert.equal(ty({ day_of_week: V('day') }), 'number');
  });
  test('any, null and text literals that spell a date are accepted', () => {
    assert.deepEqual(probs({ add_days: [V('mystery'), V('mystery')] }), []);
    assert.deepEqual(probs({ add_days: [null, null] }), []);
    assert.equal(ty({ add_days: [null, null] }), 'date');
    assert.deepEqual(probs({ add_days: ['2026-04-01', 1] }), []);
    assert.deepEqual(probs({ add_minutes: ['2026-04-01T10:00:00Z', 1] }), []);
    assert.deepEqual(probs({ days_between: ['2026-04-01', '2026-04-09'] }), []);
    assert.deepEqual(probs({ week_start: ['2026-04-01'] }), []);
  });
  test('mismatches: exact message and the argument path', () => {
    assert.deepEqual(T({ add_days: [V('km'), 1] }), { type: 'any', problems: [P('Expected date, got number.', '/add_days/0')] });
    assert.deepEqual(probs({ add_days: [V('day'), V('amount')] }), [P('Expected number, got currency.', '/add_days/1')]);
    assert.deepEqual(probs({ add_days: [V('day'), 'x'] }), [P('Expected number, got text.', '/add_days/1')]);
    assert.deepEqual(probs({ add_days: [V('at'), 1] }), [P('Expected date, got datetime.', '/add_days/0')]);
    assert.deepEqual(probs({ add_days: ['soon', 1] }), [P('Expected date, got text.', '/add_days/0')]);
    assert.deepEqual(probs({ add_minutes: [V('day'), 1] }), [P('Expected datetime, got date.', '/add_minutes/0')]);
    assert.deepEqual(probs({ add_minutes: ['2026-04-01', 1] }), [P('Expected datetime, got text.', '/add_minutes/0')]);
    assert.deepEqual(probs({ days_between: [V('day'), V('at')] }), [P('Expected date, got datetime.', '/days_between/1')]);
    assert.deepEqual(probs({ local_date: [V('day'), 'Z'] }), [P('Expected datetime, got date.', '/local_date/0')]);
    assert.deepEqual(probs({ local_date: [V('at'), 5] }), [P('Expected text, got number.', '/local_date/1')]);
    assert.deepEqual(probs({ day_of_week: [V('at')] }), [P('Expected date, got datetime.', '/day_of_week/0')]);
    assert.deepEqual(probs({ week_start: [V('km')] }), [P('Expected date, got number.', '/week_start/0')]);
    assert.deepEqual(probs({ month_start: [V('nums')] }), [P('Expected date, got list of number.', '/month_start/0')]);
    assert.deepEqual(probs({ month_start: [V('rec')] }), [P('Expected date, got record.', '/month_start/0')]);
    assert.equal(ty({ month_start: [V('km')] }), 'any');
  });
  test('all arguments are checked and reported in order; extra arguments are inferred but unjudged', () => {
    assert.deepEqual(probs({ days_between: [V('km'), V('km')] }), [P('Expected date, got number.', '/days_between/0'), P('Expected date, got number.', '/days_between/1')]);
    assert.deepEqual(probs({ day_of_week: [V('day'), V('km')] }), []);
    assert.deepEqual(paths({ day_of_week: [V('day'), BAD] }), ['/day_of_week/1']);
    assert.equal(ty({ day_of_week: [V('day'), 'x'] }), 'number');
    assert.deepEqual(paths({ add_days: [BAD, 1] }), ['/add_days/0']);
    assert.deepEqual(probs({ add_days: { add_days: [V('km'), 1] } }), [P('Expected date, got number.', '/add_days/add_days/0')]);
    assert.deepEqual(paths({ add_days: { week_start: [V('km')] } }), ['/add_days/week_start/0']);
  });
});

describe('[rules] [types] list operators', () => {
  test('non-lists are refused with the operator name', () => {
    for (const op of ['sum', 'count', 'filter', 'map', 'reduce', 'all', 'some', 'none', 'find']) {
      assert.deepEqual(probs({ [op]: [V('km')] }), [P(`"${op}" needs a list, got number.`, `/${op}/0`)], op);
      assert.deepEqual(probs({ [op]: [V('rec')] }), [P(`"${op}" needs a list, got record.`, `/${op}/0`)], op);
      assert.deepEqual(probs({ [op]: [V('mystery')] }), [], op);
      assert.deepEqual(probs({ [op]: [null] }), [], op);
      assert.deepEqual(probs({ [op]: [V('nums')] }), [], op);
    }
    assert.deepEqual(probs({ count: V('km') }), [P('"count" needs a list, got number.', '/count')]);
    assert.deepEqual(probs({ count: [V('names')] }), []);
    assert.deepEqual(probs({ count: [V('name')] }), [P('"count" needs a list, got text.', '/count/0')]);
    assert.deepEqual(probs({ count: [] }), []);
  });
  test('result types', () => {
    assert.equal(ty({ count: [V('nums')] }), 'number');
    assert.deepEqual(ty({ filter: [V('nums'), true] }), { list: 'number' });
    assert.equal(ty({ filter: [V('km'), true] }), 'any');
    assert.equal(ty({ filter: [V('mystery'), true] }), 'any');
    assert.equal(ty({ find: [V('nums'), true] }), 'number');
    assert.equal(ty({ find: [V('mystery'), true] }), 'any');
    assert.equal(ty({ find: [V('km'), true] }), 'any');
    for (const op of ['all', 'some', 'none']) assert.equal(ty({ [op]: [V('nums'), true] }), 'boolean');
    assert.deepEqual(ty({ map: [V('nums'), 'x'] }), { list: 'text' });
    assert.deepEqual(ty({ map: [V('nums'), V('mystery')] }), 'any');
    assert.deepEqual(ty({ map: [V('nums')] }), 'any');
    assert.deepEqual(ty({ map: [V('nums'), null] }), 'any');
    assert.equal(ty({ sum: [V('nums')] }), 'number');
    assert.equal(ty({ sum: [V('amts')] }), 'currency');
    assert.equal(ty({ sum: [V('names')] }), 'any');
    assert.equal(ty({ sum: [V('mystery')] }), 'any');
    assert.equal(ty({ sum: [V('nums'), 'x'] }), 'any', 'with an expression the basis is its type');
    const en = { inputs: { rs: { list: { record: { b: 'currency', c: 'text' } } } }, params: {} };
    assert.equal(ty({ sum: [V('rs'), V('b')] }, en), 'currency');
    assert.equal(ty({ sum: [V('rs'), V('c')] }, en), 'any');
  });
  test('the body is typed against the element', () => {
    const e2 = { inputs: { lines: { list: { record: { qty: 'number', price: 'currency', day: 'date' } } }, km: 'number' }, params: {} } as Any;
    assert.deepEqual(ty({ map: [V('lines'), { '*': [V('qty'), V('price')] }] }, e2), { list: 'currency' });
    assert.deepEqual(probs({ map: [V('lines'), { '*': [V('qty'), V('price')] }] }, e2), []);
    assert.deepEqual(probs({ filter: [V('lines'), { '>': [V('price'), V('qty')] }] }, e2), [P('Compared values need the same kind of value, got currency and number.', '/filter/1')]);
    assert.deepEqual(probs({ all: [V('lines'), { '>': [V('price'), V('qty')] }] }, e2), [P('Compared values need the same kind of value, got currency and number.', '/all/1')]);
    assert.deepEqual(probs({ map: [V('lines'), { '+': [V('price'), V('qty')] }] }, e2), [P('Operands of "+" need the same kind of value, got currency and number.', '/map/1')]);
    assert.equal(ty({ sum: [V('lines'), { '*': [V('qty'), V('price')] }] }, e2), 'currency');
    assert.deepEqual(ty({ map: [V('lines'), V('price')] }, e2), { list: 'currency' });
    assert.deepEqual(ty({ map: [V('lines'), V('day')] }, e2), { list: 'date' });
    assert.equal(ty({ map: [V('lines'), V('km')] }, e2), 'any', 'outer inputs are not visible inside the body');
    assert.deepEqual(ty({ find: [V('lines'), true] }, e2), { record: { qty: 'number', price: 'currency', day: 'date' } });
  });
  test('reduce: typed accumulator', () => {
    const e2 = { inputs: { amts: { list: 'currency' }, nums: { list: 'number' }, init: 'currency' }, params: {} } as Any;
    assert.equal(ty({ reduce: [V('amts'), { '+': [V('current'), V('accumulator')] }, V('init')] }, e2), 'currency');
    assert.deepEqual(probs({ reduce: [V('amts'), { '+': [V('current'), V('accumulator')] }, V('init')] }, e2), []);
    assert.deepEqual(probs({ reduce: [V('amts'), 'x', V('init')] }, e2), [P('Each step of "reduce" gives text, but the accumulator is currency.', '/reduce/1')]);
    assert.deepEqual(probs({ reduce: [V('amts'), V('current'), V('init')] }, e2), []);
    assert.deepEqual(probs({ reduce: [V('amts'), 1, V('init')] }, e2), [], 'a number literal fits a currency accumulator');
    assert.deepEqual(probs({ reduce: [V('nums'), V('current'), V('init')] }, e2), [P('Each step of "reduce" gives number, but the accumulator is currency.', '/reduce/1')]);
    assert.equal(ty({ reduce: [V('nums'), V('current'), V('init')] }, e2), 'currency');
    assert.deepEqual(probs({ reduce: [V('nums'), { '+': [V('current'), 1] }, V('nums')] }, e2), [P('Each step of "reduce" gives number, but the accumulator is list of number.', '/reduce/1')]);
    assert.deepEqual(probs({ reduce: [V('amts'), null, V('init')] }, e2), []);
    assert.deepEqual(probs({ reduce: [V('amts'), V('mystery'), V('init')] }, e2), []);
    assert.equal(ty({ reduce: [V('amts'), 'x'] }, e2), 'any');
    assert.deepEqual(probs({ reduce: [V('amts'), 'x'] }, e2), []);
    assert.equal(ty({ reduce: [V('amts')] }, e2), 'any');
    assert.equal(ty({ reduce: [V('amts'), 1, null] }, e2), 'any');
    assert.equal(ty({ reduce: [V('amts'), 1, V('mystery')] }, e2), 'any');
    assert.equal(ty({ reduce: [V('mystery'), 'x', V('init')] }, e2), 'currency');
    assert.deepEqual(probs({ reduce: [V('mystery'), 'x', V('init')] }, e2), [P('Each step of "reduce" gives text, but the accumulator is currency.', '/reduce/1')]);
  });
  test('reduce: a bare number literal start adopts the step kind', () => {
    const e2 = { inputs: { amts: { list: 'currency' }, nums: { list: 'number' }, names: { list: 'text' } }, params: {} } as Any;
    assert.equal(ty({ reduce: [V('amts'), { '+': [V('current'), V('accumulator')] }, 0] }, e2), 'currency');
    assert.deepEqual(probs({ reduce: [V('amts'), { '+': [V('current'), V('accumulator')] }, 0] }, e2), []);
    assert.equal(ty({ reduce: [V('nums'), { '+': [V('current'), V('accumulator')] }, 0] }, e2), 'number');
    assert.equal(ty({ reduce: [V('amts'), { '+': [V('accumulator'), V('current')] }, 0] }, e2), 'currency');
    assert.equal(ty({ reduce: [V('amts'), { '+': [{ var: ['accumulator'] }, V('current')] }, 0] }, e2), 'currency');
    assert.deepEqual(probs({ reduce: [V('amts'), { '+': [{ var: ['accumulator'] }, V('current')] }, 0] }, e2), []);
    assert.deepEqual(probs({ reduce: [V('amts'), { '+': [{ var: ['accumulator', 5] }, V('current')] }, 0] }, e2), [P('Operands of "+" need the same kind of value, got number and currency.', '/reduce/1')]);
    assert.deepEqual(probs({ reduce: [V('amts'), { '+': [{ var: ['accumulator', 'x'] }, V('current')] }, 0] }, e2).length, 2);
    assert.equal(ty({ reduce: [V('amts'), V('mystery'), 0] }, e2), 'any');
    assert.equal(ty({ reduce: [V('amts'), null, 0] }, e2), 'any');
    assert.deepEqual(T({ reduce: [V('names'), V('current'), 0] }, e2), { type: 'any', problems: [P('Each step of "reduce" gives text, but the accumulator is a number.', '/reduce/1')] });
  });
});

describe('[rules] [types] rule calls', () => {
  const callee = (key: string, version?: number) =>
    key === 'tax' ? { inputs: { amt: 'currency', n: 'number', t: 'text', l: { list: 'number' } }, output: version === 2 ? 'number' : 'currency' }
      : key === 'rec' ? { inputs: { r: { record: { a: 'number' } } }, output: { list: 'text' } } : null;
  const e = { inputs: env.inputs, params: env.params, callee } as Any;
  const R = (...args: unknown[]) => ({ rule: args });
  test('output type, unknown callee, version passed through', () => {
    assert.equal(ty(R('tax', {}), e), 'currency');
    assert.equal(ty(R('tax', {}, { version: 2 }), e), 'number');
    assert.equal(ty(R('tax', {}, { version: '2' }), e), 'currency');
    assert.equal(ty(R('tax', {}, {}), e), 'currency');
    assert.equal(ty(R('tax', {}, null), e), 'currency');
    assert.equal(ty(R('nope', {}), e), 'any');
    assert.equal(ty(R(5, {}), e), 'any');
    assert.equal(ty(R('tax', {})), 'any', 'no callee resolver in the env');
    assert.deepEqual(ty(R('rec', {}), e), { list: 'text' });
    assert.equal(ty({ rule: 'tax' }, e), 'currency');
    const seen: unknown[][] = [];
    const spy = { ...e, callee: (...a: unknown[]) => (seen.push(a), null) };
    ty(R('tax', {}, { version: 3 }), spy);
    ty(R('tax', {}), spy);
    assert.deepEqual(seen, [['tax', 3], ['tax', undefined]]);
  });
  test('bound inputs are checked: message and path', () => {
    assert.deepEqual(T(R('tax', { amt: V('km') }), e), { type: 'currency', problems: [P('Input "amt" of "tax" is currency, got number.', '/rule/1/amt')] });
    assert.deepEqual(probs(R('tax', { n: V('amount') }), e), [P('Input "n" of "tax" is number, got currency.', '/rule/1/n')]);
    assert.deepEqual(probs(R('tax', { t: 5 }), e), [P('Input "t" of "tax" is text, got number.', '/rule/1/t')]);
    assert.deepEqual(probs(R('tax', { l: V('names') }), e), [P('Input "l" of "tax" is list of number, got list of text.', '/rule/1/l')]);
    assert.deepEqual(probs(R('rec', { r: V('km') }), e), [P('Input "r" of "rec" is record, got number.', '/rule/1/r')]);
    assert.deepEqual(probs(R('rec', { r: V('rec') }), e), []);
  });
  test('a number literal adopts a currency input; nothing else does; any and null fit; unknown names are not judged', () => {
    assert.deepEqual(probs(R('tax', { amt: 5 }), e), []);
    assert.deepEqual(probs(R('tax', { amt: { '+': [1, 2] } }), e), [P('Input "amt" of "tax" is currency, got number.', '/rule/1/amt')]);
    assert.deepEqual(probs(R('tax', { amt: 'x' }), e), [P('Input "amt" of "tax" is currency, got text.', '/rule/1/amt')]);
    assert.deepEqual(probs(R('tax', { n: 5 }), e), []);
    assert.deepEqual(probs(R('tax', { amt: V('mystery'), n: null }), e), []);
    assert.deepEqual(probs(R('tax', { extra: 'x' }), e), []);
    assert.deepEqual(probs(R('tax', { toString: 'x' }), e), []);
    assert.deepEqual(probs(R('tax', null), e), []);
    assert.deepEqual(probs(R('tax', [V('km')]), e), []);
    assert.deepEqual(probs(R('tax', 'x'), e), []);
  });
  test('inputs are inferred even when the callee is unknown; names are escaped in the path', () => {
    assert.deepEqual(paths(R('nope', { a: BAD }), e), ['/rule/1/a']);
    assert.deepEqual(paths(R('nope', { 'a/b~c': BAD }), e), ['/rule/1/a~1b~0c']);
    const e3 = { inputs: { n: 'number' }, params: {}, callee: () => ({ inputs: { 'a/b~c': 'currency' }, output: 'number' }) } as Any;
    assert.deepEqual(probs(R('k', { 'a/b~c': V('n') }), e3), [P('Input "a/b~c" of "k" is currency, got number.', '/rule/1/a~1b~0c')]);
  });
  test('the rule path is relative to the enclosing path', () => {
    assert.deepEqual(probs({ '+': [1, R('tax', { amt: V('km') })] }, e), [P('Input "amt" of "tax" is currency, got number.', '/+/1/rule/1/amt')]);
  });
});

describe('[rules] [types] paths, escapes and depth', () => {
  test('operator names with / and ~ are escaped in the path', () => {
    assert.deepEqual(paths({ 'a/b~c': [BAD] }), ['/a~1b~0c/0']);
    assert.deepEqual(paths({ 'a/b~c': BAD }), ['/a~1b~0c']);
  });
  test('single args sit at the operator path, array args at an index', () => {
    assert.deepEqual(paths({ '!': BAD }), ['/!']);
    assert.deepEqual(paths({ '!': [BAD] }), ['/!/0']);
    assert.deepEqual(paths({ '!': [1, BAD] }), ['/!/1']);
    assert.deepEqual(paths([1, BAD]), ['/1']);
    assert.deepEqual(paths([[BAD]]), ['/0/0']);
  });
  test('too deeply nested expressions give one invalid_definition problem', () => {
    let e: unknown = 1;
    for (let i = 0; i < 20000; i++) e = { '+': [e, 1] };
    assert.deepEqual(T(e), { type: 'any', problems: [{ level: 'error', code: 'invalid_definition', message: 'The expression is nested too deeply to check.', path: '' }] });
  });
  test('a problem is exactly {level, code, message, path}', () => {
    const p = probs(BAD)[0];
    assert.deepEqual(p, { level: 'error', code: 'type_mismatch', message: 'Operands of "+" need the same kind of value, got number and text.', path: '' });
  });
});
