import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './evaluate.ts';
import { classifyRangeError, measure, validateExpr } from './limits.ts';

describe('[rules] limits hold', () => {
  const run = (e: unknown, d: unknown = {}) => evaluate(e, d, { mode: 'strict' });
  test('node and depth limits are checked before evaluation', () => {
    let deep: unknown = 1; for (let i = 0; i < 100_000; i++) deep = { '!': [deep] };
    assert.equal(run(deep).errors[0].limit, 'depth');
    assert.equal(run({ '+': Array(5001).fill(1) }).errors[0].limit, 'nodes');
  });
  test('the limits apply in legacy mode too, and are reported once', () => {
    const r = evaluate({ '+': Array(5001).fill(1) }, {}, { mode: 'legacy' });
    assert.equal(r.value, null);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].code, 'limit');
  });
  test('a rule at exactly 64 levels and under 5,000 nodes runs', () => {
    let e: unknown = 1; for (let i = 0; i < 63; i++) e = { '!!': [e] };
    assert.equal(measure(e).depth, 64);
    assert.equal(run(e).errors.length, 0);
    assert.equal(run({ '!!': [e] }).errors[0].limit, 'depth');
    assert.equal(run({ '+': Array(4999).fill(1) }).value, 4999);
  });
  test('measure is iterative and counts nodes and nesting', () => {
    assert.deepEqual(measure(1), { nodes: 1, depth: 1 });
    assert.deepEqual(measure({ '+': [1, { var: 'a' }] }), { nodes: 4, depth: 3 });
    let deep: unknown = 1; for (let i = 0; i < 200_000; i++) deep = [deep];
    assert.equal(measure(deep).depth, 200_001);
  });

  // The plan's `$.xs` inside the element scope resolves against the element (paths.ts), so the runaway shape here is a
  // list of lists: 400 x 400 = 160,000 element visits.
  test('ops stop runaway list work', () => {
    const rows = Array.from({ length: 400 }, () => Array.from({ length: 400 }, (_, i) => i));
    const e = { map: [{ var: 'xs' }, { reduce: [{ var: '' }, { '+': [{ var: 'current' }, { var: 'accumulator' }] }, 0] }] };
    const r = run(e, { xs: rows });
    assert.equal(r.errors[0].limit, 'ops');
    assert.equal(r.value, null);
    assert.match(r.errors[0].message, /100,000 operations/);
    assert.doesNotMatch(r.errors[0].message, /nested|depth/i);
  });
  test('the ops limit can be lowered by the caller', () => {
    const r = evaluate({ '+': [{ '+': [1] }, { '+': [1] }, { '+': [1] }] }, {}, { mode: 'strict', limits: { ops: 2 } });
    assert.equal(r.errors[0].limit, 'ops');
  });
  test('reduce + cat growth is bounded: by the text cap, and by the work it copies', () => {
    const doubling = { reduce: [{ var: 'xs' }, { cat: [{ var: 'accumulator' }, { var: 'accumulator' }] }, 'x'] };
    const r = run(doubling, { xs: Array(40).fill(1) });
    assert.equal(r.errors[0].limit, 'textBytes');
    assert.equal(r.value, null);
    // Steady 90 KB text, 10,000 steps: each cat copies the whole text, which the budget charges for.
    const steady = { reduce: [{ var: 'xs' }, { substr: [{ cat: [{ var: 'accumulator' }, 'y'] }, 0, 90_000] }, { var: 's' }] };
    const r2 = run(steady, { xs: Array(10_000).fill(1), s: 'x'.repeat(90_000) });
    assert.equal(r2.errors[0].code, 'limit');
    assert.equal(r2.errors[0].limit, 'ops');
    assert.equal(r2.value, null);
  });
  test('reduce + merge copying is charged by the items copied', () => {
    const grow = { reduce: [{ var: 'xs' }, { merge: [{ var: 'accumulator' }, [{ var: 'current' }]] }, []] };
    const r = run(grow, { xs: Array.from({ length: 9000 }, (_, i) => i) });
    assert.equal(r.errors[0].code, 'limit');
    assert.equal(r.errors[0].limit, 'ops');
    assert.equal(r.value, null);
    // a small merge chain is fine
    assert.deepEqual(run({ reduce: [{ var: 'xs' }, { merge: [{ var: 'accumulator' }, [{ var: 'current' }]] }, []] }, { xs: [1, 2, 3] }).value, [1, 2, 3]);
  });
  test('list, text and output caps', () => {
    assert.equal(run({ merge: [{ var: 'a' }, { var: 'a' }] }, { a: Array(6000).fill(0) }).errors[0].limit, 'listItems');
    assert.equal(run({ cat: [{ var: 's' }, { var: 's' }] }, { s: 'x'.repeat(60_000) }).errors[0].limit, 'textBytes');
    assert.equal(run({ map: [{ var: 'a' }, { cat: [{ var: '' }, 'x'.repeat(50_000)] }] }, { a: Array(30).fill('y') }).errors[0].limit, 'outputBytes');
    assert.equal(run({ var: 'a' }, { a: 'é'.repeat(60_000) }).errors[0].limit, 'textBytes'); // 120,000 bytes
  });
  test('legacy mode caps too, and the value is empty', () => {
    const r = evaluate({ cat: [{ var: 's' }, { var: 's' }] }, { s: 'x'.repeat(60_000) }, { mode: 'legacy' });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].limit, 'textBytes');
  });
  test('a RangeError is a depth limit only when it is the stack', () => {
    assert.equal(classifyRangeError(new RangeError('Maximum call stack size exceeded'))?.limit, 'depth');
    assert.equal(classifyRangeError(new RangeError('Invalid string length'))?.limit, 'textBytes');
    assert.equal(classifyRangeError(new RangeError('Invalid array length'))?.limit, 'listItems');
    assert.equal(classifyRangeError(new RangeError('toFixed() digits argument must be between 0 and 100')), null);
    let data: unknown = 1; for (let i = 0; i < 100_000; i++) data = { a: data };
    const r = run({ var: 'a' }, data as object);
    assert.equal(r.errors[0].limit, 'depth');
    assert.match(r.errors[0].message, /value is nested/);
  });
  test('identical errors are reported once', () => {
    const r = run({ map: [{ var: 'xs' }, { '/': [1, 0] }] }, { xs: [1, 2, 3] });
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].code, 'division_by_zero');
  });
});

describe('[rules] shape validation', () => {
  const v = (e: unknown) => validateExpr(e, { mode: 'strict' });
  test('strict + - * need operands', () => {
    for (const e of [{ '+': [] }, { '*': [] }, { '-': [] }, { '-': [1, 2, 3] }]) {
      const p = v(e);
      assert.equal(p.length, 1, JSON.stringify(e));
      assert.equal(p[0].code, 'invalid_definition');
      assert.equal(p[0].level, 'error');
      assert.equal(p[0].path, '');
    }
    assert.equal(v({ '*': [{ '+': [] }, 2] })[0].path, '/*/0');
    assert.deepEqual(v({ '+': [1, 2] }), []);
    assert.deepEqual(v({ '-': [1] }), []);
    assert.deepEqual(v({ '-': { var: 'km' } }), [], 'a single non-list operand is json-logic shorthand');
    assert.deepEqual(validateExpr({ '+': [] }, { mode: 'legacy' }), []);
  });
  test('size limits are problems too; a record argument of rule is not an expression', () => {
    assert.match(v({ '+': Array(5001).fill(1) })[0].message, /nodes/);
    let deep: unknown = 1; for (let i = 0; i < 70; i++) deep = { '!': [deep] };
    assert.match(v(deep)[0].message, /depth/);
    assert.deepEqual(v({ rule: ['k', { '+': 1 }] }), []);
  });
  test('strict evaluation of a malformed + - * is an error, not a silent null', () => {
    for (const e of [{ '+': [] }, { '*': [] }, { '-': [] }]) {
      const r = evaluate(e, {}, { mode: 'strict' });
      assert.equal(r.errors[0].code, 'invalid_argument', JSON.stringify(e));
    }
    assert.equal(evaluate({ '+': [] }, {}, { mode: 'legacy' }).errors.length, 0);
  });
});

describe('[rules] limits under review: hostile values stay bounded in time and memory', () => {
  const run = (e: unknown, d: unknown = {}, mode: 'strict' | 'legacy' = 'strict') => evaluate(e, d, { mode });
  // No clock anywhere in this suite: a hostile value is shown to stay bounded by the error it ends in (which limit, and that
  // no value came out), not by how long it took, so the tests mean the same under coverage or mutation instrumentation.
  // [acc, acc] shares one child twice, so 40 steps describe 2^40 leaves: every copy (output, ==, text, trace) explodes.
  const doubling = { reduce: [{ var: 'xs' }, [{ var: 'accumulator' }, { var: 'accumulator' }], 0] };
  const xs40 = { xs: Array(40).fill(1) };

  test('a value that doubles by sharing stops with outputBytes, at once', () => {
    for (const e of [doubling, { '==': [doubling, 1] }, { cat: [doubling] }, { length: doubling }, { in: [1, doubling] }]) {
      for (const mode of ['strict', 'legacy'] as const) {
        const r = run(e, xs40, mode);
        assert.equal(r.value, null, JSON.stringify(e));
        assert.equal(r.errors[0]?.code, 'limit', JSON.stringify(e));
        assert.equal(r.errors[0]?.limit, 'outputBytes', JSON.stringify(e));
      }
    }
    const tr = evaluate(doubling, xs40, { mode: 'strict', trace: true });
    assert.equal(tr.errors[0]?.limit, 'outputBytes');
  });

  test('copying a big value for ==, <, in, length or substr is charged to the ops budget', () => {
    const big = Array.from({ length: 9000 }, () => 'x'.repeat(100)); // about 1 MB of JSON
    const keep = (test: unknown) => ({ length: { reduce: [{ var: 'xs' }, { if: [test, { var: 'accumulator' }, { var: 'accumulator' }] }, { var: 'big' }] } });
    const acc = { var: 'accumulator' };
    for (const test of [{ '==': [acc, 1] }, { '<': [acc, 1] }, { in: ['zz', acc] }, { length: { cat: [acc] } }, { substr: [acc, 0, 1] }]) {
      for (const mode of ['strict', 'legacy'] as const) {
        const r = run(keep(test), { xs: Array(10_000).fill(1), big }, mode);
        const ordersAList = mode === 'strict' && '<' in (test as object); // strict refuses that outright
        // ops, or the text cap when the copy is itself a text (cat)
        assert.equal(r.errors[0]?.code, ordersAList ? 'type_mismatch' : 'limit', JSON.stringify(test) + mode);
        assert.equal(r.value, null);
        // Counted work: the budget ran out (the copies were charged: 10,000 steps of a 1 MB value would be 80 million
        // operations), or, for `cat`, the text cap stopped the copy. A copy that was not charged would let the run finish.
        if (!ordersAList) assert.ok(['ops', 'textBytes'].includes(r.errors[0]?.limit ?? ''), `${JSON.stringify(test)} ${mode}: ${r.errors[0]?.limit}`);
        if (!ordersAList && !('length' in (test as object))) assert.equal(r.errors[0]?.limit, 'ops', JSON.stringify(test) + mode);
      }
    }
    // a 100 KB text read by position or measured each step is charged too
    for (const step of [{ length: acc }, { var: 'accumulator.5' }]) {
      const e = { reduce: [{ var: 'xs' }, { if: [step, acc, acc] }, { var: 's' }] };
      const r = run(e, { xs: Array(10_000).fill(1), s: 'é'.repeat(50_000) });
      assert.equal(r.errors[0]?.code, 'limit', JSON.stringify(step));
      assert.equal(r.errors[0]?.limit, 'ops', JSON.stringify(step));
      assert.equal(r.value, null);
    }
    // ordinary sizes are cheap
    assert.equal(run({ '==': [{ var: 'a' }, { var: 'a' }] }, { a: Array(1000).fill('x') }).value, true);
  });

  test('a trace keeps at most about outputBytes of values', () => {
    const big = Array.from({ length: 9000 }, () => 'x'.repeat(100));
    const e = { length: { reduce: [{ var: 'xs' }, { if: [false, 1, { var: 'accumulator' }] }, { var: 'big' }] } };
    const r = evaluate(e, { xs: Array(3000).fill(1), big }, { mode: 'strict', trace: true });
    assert.equal(r.value, 9000);
    assert.ok(JSON.stringify(r.nodes).length < 3 * 1_048_576, String(JSON.stringify(r.nodes).length));
    assert.equal(r.nodes!.at(-1)!.op, '…truncated');
  });

  test('reading big data is not refused; only values the rule builds are weighed', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i, note: 'n'.repeat(300) })); // about 1.6 MB
    assert.equal(run({ length: { var: 'rows' } }, { rows }).value, 5000);
    assert.equal(run({ count: [{ var: 'rows' }, { '>': [{ var: 'id' }, 10] }] }, { rows }).value, 4989);
  });

  test('validation does not look inside a literal record (it is data)', () => {
    assert.deepEqual(validateExpr({ a: { '+': [] }, b: 1 }, { mode: 'strict' }), []);
    assert.equal(evaluate({ a: { '+': [] }, b: 1 }, {}, { mode: 'strict' }).errors.length, 0);
  });
});
