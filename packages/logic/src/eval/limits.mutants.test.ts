// Track R: exact assertions for limits.ts: static size, the strict shape walk, byte lengths and RangeError classes.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LOGIC_LIMITS } from '@wb/types';
import { classifyRangeError, measure, sizeProblem, textOver, utf8Length, validateExpr } from './limits.ts';

const nest = (n: number, wrap: (x: unknown) => unknown, leaf: unknown = 1): unknown => {
  let e = leaf;
  for (let i = 0; i < n; i++) e = wrap(e);
  return e;
};

describe('[rules] limits: measure counts nodes and depth exactly', () => {
  test('scalars are one node at depth one', () => {
    for (const v of [1, 'x', true, false, null, undefined, 0, '']) assert.deepEqual(measure(v), { nodes: 1, depth: 1 }, String(v));
  });
  test('lists are nodes; their items are children', () => {
    assert.deepEqual(measure([]), { nodes: 1, depth: 1 });
    assert.deepEqual(measure([1]), { nodes: 2, depth: 2 });
    assert.deepEqual(measure([1, 2, 3]), { nodes: 4, depth: 2 });
    assert.deepEqual(measure([[1, 2], 3]), { nodes: 5, depth: 3 });
    assert.deepEqual(measure([[[]]]), { nodes: 3, depth: 3 });
  });
  test('the argument list of an operator call is not a node, any other list is', () => {
    assert.deepEqual(measure({ '+': [] }), { nodes: 1, depth: 1 });
    assert.deepEqual(measure({ '+': [1, 2] }), { nodes: 3, depth: 2 });
    assert.deepEqual(measure({ '+': [[1, 2]] }), { nodes: 4, depth: 3 });
    assert.deepEqual(measure({ '+': { a: 1 } }), { nodes: 3, depth: 3 });
    assert.deepEqual(measure({ '+': 1 }), { nodes: 2, depth: 2 });
    assert.deepEqual(measure({ a: [1, 2] }), { nodes: 3, depth: 2 }, 'any one-key record is a call');
  });
  test('a record with other than one key keeps its list values as nodes', () => {
    assert.deepEqual(measure({}), { nodes: 1, depth: 1 });
    assert.deepEqual(measure({ a: 1, b: 2 }), { nodes: 3, depth: 2 });
    assert.deepEqual(measure({ a: [1, 2], b: 2 }), { nodes: 5, depth: 3 });
    assert.deepEqual(measure({ a: 1, b: [1, 2] }), { nodes: 5, depth: 3 });
    assert.deepEqual(measure({ a: [], b: [] }), { nodes: 3, depth: 2 });
  });
  test('depth is the longest chain, not the last or the widest', () => {
    assert.deepEqual(measure([[[1]], 2]), { nodes: 5, depth: 4 });
    assert.deepEqual(measure([2, [[1]]]), { nodes: 5, depth: 4 });
    assert.deepEqual(measure({ '+': [{ '-': [1] }, 2, { '*': [3, 4] }] }), { nodes: 7, depth: 3 });
    assert.deepEqual(measure({ '+': [1, { '-': [{ '*': [1, 2] }] }] }), { nodes: 6, depth: 4 });
  });
  test('measure of a scalar below a deep chain', () => {
    assert.deepEqual(measure(nest(10, (x) => ({ '!': [x] }))), { nodes: 11, depth: 11 });
    assert.deepEqual(measure(nest(10, (x) => [x])), { nodes: 11, depth: 11 });
    assert.deepEqual(measure(nest(10, (x) => ({ a: x }))), { nodes: 11, depth: 11 });
  });
  test('measure is memoized per object: the same object twice gives the same result object', () => {
    const e = { '+': [1, 2] };
    const first = measure(e);
    assert.deepEqual(first, { nodes: 3, depth: 2 });
    assert.equal(measure(e), first);
    const arr = [1, 2];
    assert.equal(measure(arr), measure(arr));
    assert.notEqual(measure({ '+': [1, 2] }), first, 'an equal but different object is its own entry');
  });
  test('a scalar is measured afresh each time', () => {
    assert.notEqual(measure(1), measure(1));
    assert.notEqual(measure(null), measure(null));
  });
});

describe('[rules] limits: sizeProblem order, boundary and wording', () => {
  test('exactly at the limit passes, one over fails', () => {
    assert.equal(sizeProblem(nest(63, (x) => ({ '!!': [x] }))), undefined);
    assert.equal(measure(nest(63, (x) => ({ '!!': [x] }))).depth, 64);
    assert.deepEqual(sizeProblem(nest(64, (x) => ({ '!!': [x] }))), { limit: 'depth', message: 'The expression is nested 65 levels deep; the limit is 64 (depth).' });
    assert.equal(sizeProblem({ '+': Array(4999).fill(1) }), undefined);
    assert.equal(measure({ '+': Array(4999).fill(1) }).nodes, 5000);
    assert.deepEqual(sizeProblem({ '+': Array(5000).fill(1) }), { limit: 'nodes', message: 'The expression has 5,001 nodes; the limit is 5,000 (nodes).' });
  });
  test('depth is reported before nodes when both are broken', () => {
    const e = { '+': [...Array(5000).fill(1), nest(70, (x) => [x])] };
    assert.ok(measure(e).nodes > 5000);
    assert.ok(measure(e).depth > 64);
    assert.equal(sizeProblem(e)?.limit, 'depth');
    assert.equal(sizeProblem(e, { ...LOGIC_LIMITS, depth: 1000 })?.limit, 'nodes');
  });
  test('custom limits are used, with thousands separators in both numbers', () => {
    const lim = { ...LOGIC_LIMITS, depth: 1000, nodes: 2000 };
    assert.equal(sizeProblem(nest(998, (x) => [x]), lim), undefined);
    assert.equal(sizeProblem(nest(999, (x) => [x]), lim), undefined, 'depth 1,000 is allowed');
    assert.deepEqual(sizeProblem(nest(1000, (x) => [x]), lim), { limit: 'depth', message: 'The expression is nested 1,001 levels deep; the limit is 1,000 (depth).' });
    assert.deepEqual(sizeProblem({ '+': Array(2500).fill(1) }, lim), { limit: 'nodes', message: 'The expression has 2,501 nodes; the limit is 2,000 (nodes).' });
    assert.equal(sizeProblem({ '+': Array(1999).fill(1) }, lim), undefined);
    assert.equal(sizeProblem({ '+': Array(2000).fill(1) }, lim)?.limit, 'nodes');
    const tiny = { ...LOGIC_LIMITS, depth: 2, nodes: 3 };
    assert.equal(sizeProblem({ '+': [1, 2] }, tiny), undefined);
    assert.deepEqual(sizeProblem({ '+': [1, 2, 3] }, tiny), { limit: 'nodes', message: 'The expression has 4 nodes; the limit is 3 (nodes).' });
    assert.deepEqual(sizeProblem([[1]], tiny), { limit: 'depth', message: 'The expression is nested 3 levels deep; the limit is 2 (depth).' });
  });
  test('small numbers print without separators', () => {
    assert.equal(sizeProblem(1, { ...LOGIC_LIMITS, depth: 0 })?.message, 'The expression is nested 1 levels deep; the limit is 0 (depth).');
  });
});

describe('[rules] limits: validateExpr strict walk', () => {
  const v = (e: unknown) => validateExpr(e, { mode: 'strict' });
  const bad = (message: string, path: string) => ({ level: 'error', code: 'invalid_definition', message, path });

  test('empty + * - lists, with the wording of each', () => {
    assert.deepEqual(v({ '+': [] }), [bad('"+" needs at least one operand.', '')]);
    assert.deepEqual(v({ '*': [] }), [bad('"*" needs at least one operand.', '')]);
    assert.deepEqual(v({ '-': [] }), [bad('"-" needs one or two operands.', '')]);
  });
  test('- with three or more operands', () => {
    assert.deepEqual(v({ '-': [1, 2, 3] }), [bad('"-" needs one or two operands.', '')]);
    assert.deepEqual(v({ '-': [1, 2, 3, 4] }), [bad('"-" needs one or two operands.', '')]);
  });
  test('valid operand counts and single non-list operands are fine', () => {
    for (const e of [{ '+': [1] }, { '+': [1, 2, 3] }, { '*': [1] }, { '*': [1, 2, 3, 4] }, { '-': [1] }, { '-': [1, 2] }, { '-': { var: 'x' } }, { '+': 5 }, { '*': null }, { '+': 'a' }, { min: [] }, { max: [] }, { if: [] }, { '/': [] }]) {
      assert.deepEqual(v(e), [], JSON.stringify(e));
    }
  });
  test('scalars, empty containers and null are fine', () => {
    for (const e of [1, 'x', null, true, [], {}, [1, 2], undefined]) assert.deepEqual(v(e), [], String(e));
  });
  test('paths point at the offending call, in argument order', () => {
    assert.deepEqual(v({ '*': [{ '+': [] }, 2] }), [bad('"+" needs at least one operand.', '/*/0')]);
    assert.deepEqual(v({ '*': [2, { '+': [] }] }), [bad('"+" needs at least one operand.', '/*/1')]);
    assert.deepEqual(v({ '+': [{ '*': [] }, { '-': [] }] }), [bad('"*" needs at least one operand.', '/+/0'), bad('"-" needs one or two operands.', '/+/1')]);
    assert.deepEqual(v({ '+': [1, 2, { '+': [3, { '-': [1, 2, 3] }] }] }), [bad('"-" needs one or two operands.', '/+/2/+/1')]);
    assert.deepEqual(v({ '+': [[{ '*': [] }]] }), [bad('"*" needs at least one operand.', '/+/0/0')]);
  });
  test('top-level lists are walked, with indexed paths', () => {
    assert.deepEqual(v([{ '+': [] }, { '*': [] }]), [bad('"+" needs at least one operand.', '/0'), bad('"*" needs at least one operand.', '/1')]);
    assert.deepEqual(v([[{ '+': [] }]]), [bad('"+" needs at least one operand.', '/0/0')]);
    assert.deepEqual(v([1, [2, { '-': [] }]]), [bad('"-" needs one or two operands.', '/1/1')]);
  });
  test('a non-list argument of a call is walked at the call path', () => {
    assert.deepEqual(v({ '!': { '+': [] } }), [bad('"+" needs at least one operand.', '/!')]);
    assert.deepEqual(v({ '+': { '*': [] } }), [bad('"*" needs at least one operand.', '/+')]);
    assert.deepEqual(v({ a: { b: { '+': [] } } }), [bad('"+" needs at least one operand.', '/a/b')]);
  });
  test('one problem per malformed call', () => {
    assert.equal(v({ '+': [] }).length, 1);
    assert.equal(v({ '-': [1, 2, 3] }).length, 1);
  });
  test('pointer segments escape ~ and / in operator names', () => {
    assert.deepEqual(v({ 'a/b': [{ '+': [] }] }), [bad('"+" needs at least one operand.', '/a~1b/0')]);
    assert.deepEqual(v({ 'a~b': [{ '+': [] }] }), [bad('"+" needs at least one operand.', '/a~0b/0')]);
    assert.deepEqual(v({ '~/': [{ '+': [] }] }), [bad('"+" needs at least one operand.', '/~0~1/0')]);
    assert.deepEqual(v({ '//': [{ '+': [] }] }), [bad('"+" needs at least one operand.', '/~1~1/0')]);
    assert.deepEqual(v({ '~~': [{ '+': [] }] }), [bad('"+" needs at least one operand.', '/~0~0/0')]);
  });
  test('var: the default and everything in it is data', () => {
    assert.deepEqual(v({ var: ['a', { '+': [] }] }), []);
    assert.deepEqual(v({ var: [{ '+': [] }] }), []);
    assert.deepEqual(v({ var: { '+': [] } }), []);
    assert.deepEqual(v({ var: [] }), []);
    assert.deepEqual(v({ '+': [{ var: ['a', { '-': [] }] }, { '*': [] }] }), [bad('"*" needs at least one operand.', '/+/1')]);
  });
  test('rule: argument 0 is an expression, the bound-input record holds expressions by name', () => {
    assert.deepEqual(v({ rule: [{ '+': [] }] }), [bad('"+" needs at least one operand.', '/rule/0')]);
    assert.deepEqual(v({ rule: [{ '+': [] }, {}] }), [bad('"+" needs at least one operand.', '/rule/0')]);
    assert.deepEqual(v({ rule: ['k', { a: { '+': [] } }] }), [bad('"+" needs at least one operand.', '/rule/1/a')]);
    assert.deepEqual(v({ rule: ['k', { a: { '+': [] }, b: { '*': [] } }] }).map((p) => p.path).sort(), ['/rule/1/a', '/rule/1/b']);
    assert.deepEqual(v({ rule: [{ '+': [] }, { a: { '*': [] } }] }).map((p) => p.path).sort(), ['/rule/0', '/rule/1/a']);
    assert.deepEqual(v({ rule: [] }), []);
    assert.deepEqual(v({ rule: ['k'] }), []);
  });
  test('rule: bound names that look like operators are names; their values are walked at the name', () => {
    assert.deepEqual(v({ rule: ['k', { '+': [] }] }), []);
    assert.deepEqual(v({ rule: ['k', { '-': { '+': [] } }] }), [bad('"+" needs at least one operand.', '/rule/1/-')]);
    assert.deepEqual(v({ rule: ['k', { 'a/b': { '+': [] } }] }), [bad('"+" needs at least one operand.', '/rule/1/a~1b')]);
    assert.deepEqual(v({ rule: ['k', { 'a~b': { '+': [] } }] }), [bad('"+" needs at least one operand.', '/rule/1/a~0b')]);
    assert.deepEqual(v({ rule: ['k', { '~/': { '+': [] } }] }), [bad('"+" needs at least one operand.', '/rule/1/~0~1')]);
  });
  test('rule: a bound argument that is not a plain record is not walked as one', () => {
    assert.deepEqual(v({ rule: ['k', null] }), []);
    assert.deepEqual(v({ rule: ['k', 'x'] }), []);
    assert.deepEqual(v({ rule: ['k', 5] }), []);
    assert.deepEqual(v({ rule: ['k', [{ a: 1 }]] }), [], 'a list in that place is not a record');
    // arguments after the bound record are not walked
    assert.deepEqual(v({ rule: ['k', {}, { '+': [] }] }), []);
  });
  test('rule with a non-list value is walked like any call', () => {
    assert.deepEqual(v({ rule: { '+': [] } }), [bad('"+" needs at least one operand.', '/rule')]);
  });
  test('a literal record is data: nothing inside it runs', () => {
    assert.deepEqual(v({ a: { '+': [] }, b: 1 }), []);
    assert.deepEqual(v({ '+': [{ a: { '*': [] }, b: { '-': [] } }, 1] }), []);
    assert.deepEqual(v({ a: [{ '+': [] }], b: [{ '+': [] }] }), []);
    assert.deepEqual(v({ '!': [{ x: 1, y: { '+': [] } }] }), []);
  });
  test('legacy mode finds no shape problems, only size problems', () => {
    assert.deepEqual(validateExpr({ '+': [] }, { mode: 'legacy' }), []);
    assert.deepEqual(validateExpr({ '-': [1, 2, 3] }, { mode: 'legacy' }), []);
    const big = { '+': Array(5000).fill(1) };
    assert.deepEqual(validateExpr(big, { mode: 'legacy' }), [bad('The expression has 5,001 nodes; the limit is 5,000 (nodes).', '')]);
    assert.equal(validateExpr(nest(70, (x) => [x]), { mode: 'legacy' }).length, 1);
  });
  test('a size problem is the only problem, with path "", and the walk does not run', () => {
    const big = { '+': [...Array(5000).fill(1), { '*': [] }] };
    assert.deepEqual(v(big), [bad('The expression has 5,002 nodes; the limit is 5,000 (nodes).', '')]);
    const deep = nest(70, (x) => [x], { '+': [] });
    assert.deepEqual(v(deep), [bad('The expression is nested 71 levels deep; the limit is 64 (depth).', '')]);
  });
  test('custom limits are honoured, and the default is LOGIC_LIMITS', () => {
    assert.deepEqual(validateExpr({ '+': [1, 2, 3] }, { mode: 'strict', limits: { ...LOGIC_LIMITS, nodes: 3 } }), [bad('The expression has 4 nodes; the limit is 3 (nodes).', '')]);
    assert.deepEqual(validateExpr({ '+': [1, 2] }, { mode: 'strict', limits: { ...LOGIC_LIMITS, nodes: 3 } }), []);
    assert.deepEqual(validateExpr({ '+': [] }, { mode: 'strict', limits: undefined }), [bad('"+" needs at least one operand.', '')]);
    assert.equal(validateExpr(nest(64, (x) => [x]), { mode: 'strict' }).length, 1);
    assert.equal(validateExpr(nest(63, (x) => [x]), { mode: 'strict' }).length, 0);
  });
  test('a deep but legal expression is walked to its leaf', () => {
    const e = nest(60, (x) => ({ '!': [x] }), { '+': [] });
    assert.deepEqual(v(e), [bad('"+" needs at least one operand.', '/!/0'.repeat(60))]);
  });
});

describe('[rules] limits: utf8Length', () => {
  test('one, two, three and four byte characters', () => {
    assert.equal(utf8Length(''), 0);
    assert.equal(utf8Length('a'), 1);
    assert.equal(utf8Length('abc'), 3);
    assert.equal(utf8Length('\u007f'), 1);
    assert.equal(utf8Length('\u0080'), 2);
    assert.equal(utf8Length('é'), 2);
    assert.equal(utf8Length('߿'), 2);
    assert.equal(utf8Length('ࠀ'), 3);
    assert.equal(utf8Length('€'), 3);
    assert.equal(utf8Length('퟿'), 3);
    assert.equal(utf8Length(''), 3);
    assert.equal(utf8Length('￿'), 3);
    assert.equal(utf8Length('😀'), 4);
    assert.equal(utf8Length('𐀀'), 4);
    assert.equal(utf8Length('􏿿'), 4);
  });
  test('a pair is one four-byte character, and the next character is counted on its own', () => {
    assert.equal(utf8Length('😀😀'), 8);
    assert.equal(utf8Length('a😀b'), 6);
    assert.equal(utf8Length('😀é'), 6);
    assert.equal(utf8Length('é😀€'), 9);
  });
  test('lone surrogates count three bytes each', () => {
    assert.equal(utf8Length('\ud800'), 3);
    assert.equal(utf8Length('\udbff'), 3);
    assert.equal(utf8Length('\udc00'), 3);
    assert.equal(utf8Length('\udfff'), 3);
    assert.equal(utf8Length('a\ud800'), 4);
    assert.equal(utf8Length('\udc00\udc00'), 6);
    assert.equal(utf8Length('\udc00\ud800'), 6);
    assert.equal(utf8Length('퟿\udc00'), 6);
  });
  test('agrees with the platform for well-formed text', () => {
    for (const s of ['', 'hello', 'héllo wörld', '日本語', 'a😀b€é', '\u0000', 'x'.repeat(1000) + 'é', '👨‍👩‍👧']) assert.equal(utf8Length(s), Buffer.byteLength(s, 'utf8'), s);
  });
});

describe('[rules] limits: textOver', () => {
  test('ascii: over only when longer than max', () => {
    assert.equal(textOver('', 0), false);
    assert.equal(textOver('a', 0), true);
    assert.equal(textOver('abc', 10), false);
    assert.equal(textOver('abcd', 10), false);
    assert.equal(textOver('x'.repeat(10), 10), false);
    assert.equal(textOver('x'.repeat(11), 10), true);
    assert.equal(textOver('x'.repeat(34), 100), false);
    assert.equal(textOver('x'.repeat(100), 100), false);
    assert.equal(textOver('x'.repeat(101), 100), true);
  });
  test('multi-byte text is compared by bytes, not length', () => {
    assert.equal(textOver('é'.repeat(5), 10), false);
    assert.equal(textOver('é'.repeat(6), 10), true);
    assert.equal(textOver('€'.repeat(3), 9), false);
    assert.equal(textOver('€'.repeat(4), 9), true);
    assert.equal(textOver('😀😀', 8), false);
    assert.equal(textOver('😀😀', 7), true);
    assert.equal(textOver('😀😀😀', 11), true);
    assert.equal(textOver('😀😀😀', 12), false);
  });
  test('the cheap shortcut never hides a long text, and a short text is not over', () => {
    assert.equal(textOver('€'.repeat(34), 100), true); // 102 bytes
    assert.equal(textOver('€'.repeat(33), 100), false); // 99 bytes
    assert.equal(textOver('€€', 5), true);
    assert.equal(textOver('ab', 5), false);
  });
  test('the real cap', () => {
    assert.equal(textOver('x'.repeat(LOGIC_LIMITS.textBytes), LOGIC_LIMITS.textBytes), false);
    assert.equal(textOver('x'.repeat(LOGIC_LIMITS.textBytes + 1), LOGIC_LIMITS.textBytes), true);
    assert.equal(textOver('é'.repeat(LOGIC_LIMITS.textBytes / 2), LOGIC_LIMITS.textBytes), false);
    assert.equal(textOver('é'.repeat(LOGIC_LIMITS.textBytes / 2 + 1), LOGIC_LIMITS.textBytes), true);
  });
});

describe('[rules] limits: classifyRangeError', () => {
  test('the stack, case-insensitively and anywhere in the message', () => {
    const want = { limit: 'depth', message: 'A value is nested too deeply to process.' };
    assert.deepEqual(classifyRangeError(new RangeError('Maximum call stack size exceeded')), want);
    assert.deepEqual(classifyRangeError(new RangeError('MAXIMUM CALL STACK SIZE EXCEEDED')), want);
    assert.deepEqual(classifyRangeError(new RangeError('x Call Stack y')), want);
    assert.deepEqual(classifyRangeError(new RangeError('call stack')), want);
  });
  test('the engine string length', () => {
    const want = { limit: 'textBytes', message: 'A text grew past the engine limit.' };
    assert.deepEqual(classifyRangeError(new RangeError('Invalid string length')), want);
    assert.deepEqual(classifyRangeError(new RangeError('INVALID STRING LENGTH')), want);
    assert.deepEqual(classifyRangeError(new RangeError('error: invalid string length!')), want);
  });
  test('the engine array length', () => {
    const want = { limit: 'listItems', message: 'A list grew past the engine limit.' };
    assert.deepEqual(classifyRangeError(new RangeError('Invalid array length')), want);
    assert.deepEqual(classifyRangeError(new RangeError('INVALID ARRAY LENGTH')), want);
    assert.deepEqual(classifyRangeError(new RangeError('error: invalid array length!')), want);
  });
  test('anything else is not a limit', () => {
    for (const m of ['', 'toFixed() digits argument must be between 0 and 100', 'Invalid time value', 'invalid length', 'string length', 'array length', 'stack', 'call', 'Invalid  string length']) {
      assert.equal(classifyRangeError(new RangeError(m)), null, m);
    }
  });
});
