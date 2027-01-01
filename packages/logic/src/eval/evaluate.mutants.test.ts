// Track R: exact assertions that pin the behaviour Stryker's mutants of evaluate.ts would otherwise change
// (the weighers, the size and operation limits, the error record, the session guard and finish).
import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Dec, DecError } from '../decimal.ts';
import { evaluate, openSession, weigher } from './evaluate.ts';
import { POISON } from './values.ts';

const utf8 = (s: string) => Buffer.byteLength(s, 'utf8');

describe('[rules] weigher: a lower bound of the JSON size, exact', () => {
  test('scalars', () => {
    const w = weigher(1000);
    assert.equal(w(null), 4);
    assert.equal(w(undefined), 4);
    assert.equal(w(''), 2);
    assert.equal(w('abc'), 5);
    assert.equal(w(12345), 5);
    assert.equal(w(-1.5), 4);
    assert.equal(w(true), 5);
    assert.equal(w(false), 5);
    assert.equal(w(Dec.from('123456')), 6);
    assert.equal(w(Dec.from('-1.25')), 5);
    assert.equal(w(() => 1), 4);
    assert.equal(w(Symbol('s')), 4);
    assert.equal(w(10n), 4);
  });

  test('lists and records add their brackets, separators and keys', () => {
    const w = weigher(1000);
    assert.equal(w([]), 2);
    assert.equal(w([1, 2, 3]), 8);
    assert.equal(w(['ab', null]), 2 + (4 + 1) + (4 + 1));
    assert.equal(w({}), 2);
    assert.equal(w({ a: 1 }), 8);
    assert.equal(w({ ab: 'xyz', c: [true] }), 2 + (2 + 4 + 5) + (1 + 4 + 8));
    assert.equal(w([[1], [2, 3]]), 2 + (4 + 1) + (6 + 1));
  });

  test('a list saturates at cap + 1, and the boundary is exact', () => {
    // [1,2,3] weighs 8: it is cut once the running total passes the cap
    assert.equal(weigher(4)([1, 2, 3]), 5);
    assert.equal(weigher(7)([1, 2, 3]), 8);
    assert.equal(weigher(8)([1, 2, 3]), 8);
    assert.equal(weigher(100)([1, 2, 3]), 8);
    // the total reaches the cap exactly after the first item: the next one still counts
    assert.equal(weigher(4)([1, 2, 3]), 5);
    assert.equal(weigher(6)([1, 2, 3]), 7);
  });

  test('a record saturates at cap + 1, and the boundary is exact', () => {
    const rec = { a: 1, b: 2 }; // 2 + 6 + 6 = 14
    assert.equal(weigher(100)(rec), 14);
    assert.equal(weigher(14)(rec), 14);
    assert.equal(weigher(13)(rec), 14);
    assert.equal(weigher(8)(rec), 9); // after "a" the total is exactly 8: not over, so "b" still counts
    assert.equal(weigher(7)(rec), 8); // after "a" the total is 8 > 7: stop, saturate at 8
    assert.equal(weigher(1)(rec), 2);
  });

  test('a list stops reading its items once it is over the cap', () => {
    let reads = 0;
    const items = new Proxy(new Array(1000).fill(1), {
      get(t, p, r) {
        if (typeof p === 'string' && /^\d+$/.test(p)) reads++;
        return Reflect.get(t, p, r);
      },
    });
    assert.equal(weigher(10)(items), 11);
    assert.equal(reads, 5); // 2 + 2 per item: 12 > 10 after the fifth
  });

  test('a record stops reading its keys once it is over the cap', () => {
    let reads = 0;
    const rec: Record<string, number> = {};
    for (let i = 0; i < 100; i++) Object.defineProperty(rec, `k${i}`, { enumerable: true, get: () => (reads++, 1) });
    assert.equal(weigher(8)(rec), 9); // 2 + (2 + 4 + 1) = 9 > 8 after the first key
    assert.equal(reads, 1);
  });

  test('a shared part is weighed once (memoised), in lists and in records', () => {
    let reads = 0;
    const shared: Record<string, number> = {};
    Object.defineProperty(shared, 'k', { enumerable: true, get: () => (reads++, 1) });
    const w = weigher(1000);
    assert.equal(w(shared), 2 + 1 + 4 + 1);
    assert.equal(w(shared), 8);
    assert.equal(w([shared, shared, shared]), 2 + 3 * (8 + 1));
    assert.equal(reads, 1);
    const list = [1, 2];
    const w2 = weigher(1000);
    assert.equal(w2({ a: list, b: list }), 2 + (1 + 4 + 6) + (1 + 4 + 6));
  });
});

describe('[rules] evaluator limits: messages and boundaries are exact', () => {
  const ev = (expr: unknown, limits: Record<string, number>, data: unknown = {}) => evaluate(expr, data, { mode: 'legacy', limits });

  test('textBytes: a built text over the cap stops the evaluation', () => {
    const r = ev({ cat: ['x'.repeat(2000)] }, { textBytes: 1000 });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors, [{ code: 'limit', message: 'A text is longer than 1,000 bytes (textBytes).', path: '', limit: 'textBytes' }]);
    assert.deepEqual(ev({ cat: ['x'.repeat(1000)] }, { textBytes: 1000 }).errors, []);
    assert.equal(ev({ cat: ['x'.repeat(1000)] }, { textBytes: 1000 }).value, 'x'.repeat(1000));
  });

  test('listItems: a list over the cap stops the evaluation', () => {
    const r = ev(new Array(1001).fill(1), { listItems: 1000 });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors, [{ code: 'limit', message: 'A list has more than 1,000 items (listItems).', path: '', limit: 'listItems' }]);
    assert.deepEqual(ev(new Array(1000).fill(1), { listItems: 1000 }).errors, []);
  });

  test('outputBytes: a literal list that is too big is stopped where it is built', () => {
    const big = ['a'.repeat(30), 'b'.repeat(30)]; // weighs 2 + 33 + 33 = 68
    const r = ev(big, { outputBytes: 50 });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors, [{ code: 'limit', message: 'A value is larger than 50 bytes (outputBytes).', path: '', limit: 'outputBytes' }]);
    assert.deepEqual(ev(big, { outputBytes: 68 }).errors, []);
    assert.deepEqual(ev(big, { outputBytes: 68 }).value, big);
  });

  test('outputBytes: the cap reads with a thousands separator', () => {
    const r = ev(['a'.repeat(600), 'b'.repeat(600)], { outputBytes: 1000 });
    assert.equal(r.errors[0].message, 'A value is larger than 1,000 bytes (outputBytes).');
  });

  test('outputBytes: the weight must exceed the cap, equal is fine', () => {
    // two-item list of 1-digit numbers weighs 2 + 2 + 2 = 6
    assert.deepEqual(ev([1, 2], { outputBytes: 6 }).errors, []);
    assert.equal(ev([1, 2], { outputBytes: 5 }).errors.length, 1);
  });

  test('values only read (var, param) are not weighed; values built are', () => {
    const big = new Array(100).fill('abcdefghij');
    const r = evaluate({ length: { var: 'big' } }, { big }, { mode: 'legacy', limits: { outputBytes: 50 } });
    assert.deepEqual(r.errors, []);
    assert.equal(r.value, 100);
    const p = evaluate({ length: { param: 'big' } }, {}, { mode: 'strict', params: { big }, limits: { outputBytes: 50 } });
    assert.deepEqual(p.errors, []);
    assert.equal(p.value, 100);
  });

  test('ops: the budget is exceeded by one operation, not met', () => {
    const s = openSession({ mode: 'legacy', limits: { ops: 1000 } });
    assert.equal(s.guard(() => s.ctx.tick(1000, '/a')) === POISON, false);
    assert.deepEqual(s.errors, []);
    assert.equal(s.guard(() => s.ctx.tick(1, '/b')), POISON);
    assert.deepEqual(s.errors, [{ code: 'limit', message: 'The rule did more than 1,000 operations (ops).', path: '/b', limit: 'ops' }]);
    assert.equal(s.stopped, true);
  });

  test('built: texts, lists, records and Decs are checked against the caps', () => {
    const lim = { textBytes: 1000, listItems: 1000, outputBytes: 6 };
    const s = () => openSession({ mode: 'legacy', limits: lim });
    // a record that weighs 8 against a cap of 6
    const a = s();
    assert.equal(a.guard(() => a.ctx.built({ a: 1 }, '/r')), POISON);
    assert.deepEqual(a.errors, [{ code: 'limit', message: 'A value is larger than 6 bytes (outputBytes).', path: '/r', limit: 'outputBytes' }]);
    // exactly at the cap is fine: [1,2] weighs 6
    const b = s();
    assert.equal(b.guard(() => b.ctx.built([1, 2], '/r')) === POISON, false);
    assert.deepEqual(b.errors, []);
    // null, numbers, Decs and short texts are never weighed against outputBytes
    const c = s();
    for (const v of [null, 12345678, true, Dec.from('1.23456789'), 'abcdefghij']) assert.equal(c.guard(() => c.ctx.built(v, '/r')) === POISON, false);
    assert.deepEqual(c.errors, []);
    // texts and lists have their own caps
    const d = openSession({ mode: 'legacy', limits: { textBytes: 1000 } });
    assert.equal(d.guard(() => d.ctx.built('y'.repeat(1001), '/t')), POISON);
    assert.deepEqual(d.errors, [{ code: 'limit', message: 'A text is longer than 1,000 bytes (textBytes).', path: '/t', limit: 'textBytes' }]);
    const e = openSession({ mode: 'legacy', limits: { listItems: 1000 } });
    assert.equal(e.guard(() => e.ctx.built(new Array(1001).fill(0), '/l')), POISON);
    assert.deepEqual(e.errors, [{ code: 'limit', message: 'A list has more than 1,000 items (listItems).', path: '/l', limit: 'listItems' }]);
  });
});

describe('[rules] evaluator: errors, dedupe and operators', () => {
  test('an error record has only the keys it was given', () => {
    const s = openSession({ mode: 'legacy' });
    s.ctx.fail('invalid_argument', 'm', '/p');
    s.ctx.fail('limit', 'm', '/p', 'ops');
    s.ctx.fail('call_loop', 'm', '/p', undefined, 'k');
    s.ctx.fail('call_loop', 'm', '/q', 'depth', 'k');
    assert.deepEqual(s.errors, [
      { code: 'invalid_argument', message: 'm', path: '/p' },
      { code: 'limit', message: 'm', path: '/p', limit: 'ops' },
      { code: 'call_loop', message: 'm', path: '/p', rule: 'k' },
      { code: 'call_loop', message: 'm', path: '/q', limit: 'depth', rule: 'k' },
    ]);
  });

  test('the same error is reported once, and any difference makes it a new one', () => {
    const s = openSession({ mode: 'legacy' });
    const f = (code: 'limit' | 'call_loop', message: string, path: string, limit?: 'ops' | 'depth', rule?: string) => s.ctx.fail(code, message, path, limit, rule);
    f('limit', 'm', '/p', 'ops', 'k');
    f('limit', 'm', '/p', 'ops', 'k');
    assert.equal(s.errors.length, 1);
    f('call_loop', 'm', '/p', 'ops', 'k');
    f('limit', 'm2', '/p', 'ops', 'k');
    f('limit', 'm', '/p2', 'ops', 'k');
    f('limit', 'm', '/p', 'depth', 'k');
    f('limit', 'm', '/p', 'ops', 'k2');
    f('limit', 'm', '/p', 'ops');
    f('limit', 'm', '/p');
    assert.equal(s.errors.length, 8);
    f('limit', 'm', '/p', 'ops', 'k');
    f('limit', 'm', '/p');
    assert.equal(s.errors.length, 8);
  });

  test('at most 20 errors are kept', () => {
    const s = openSession({ mode: 'legacy' });
    for (let i = 0; i < 25; i++) s.ctx.fail('invalid_argument', 'm', `/${i}`);
    assert.equal(s.errors.length, 20);
    assert.equal(s.errors[19].path, '/19');
  });

  test('a decimal error inside an operator is recorded at that operator', () => {
    const r = evaluate({ or: [{ '*': [1e300, 1e300] }, true] }, {}, { mode: 'strict' });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors, [{ code: 'limit', message: 'limit: number out of range', path: '/or/0' }]);
  });

  test('an operator that throws something else unwinds to the guard', () => {
    const s = openSession({ mode: 'legacy' });
    assert.equal(s.guard(() => { throw new DecError('invalid_argument', 'x'); }), POISON);
    assert.deepEqual(s.errors, [{ code: 'invalid_argument', message: 'invalid_argument: x', path: '' }]);
    assert.equal(s.stopped, false);
  });

  test('denyOps: a denied operator is unknown, the others are not', () => {
    const r = evaluate({ rule: ['k'] }, {}, { mode: 'strict', denyOps: ['rule'] });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors, [{ code: 'invalid_argument', message: 'Unsupported rule operator "rule".', path: '' }]);
    const p = evaluate({ param: 'x' }, {}, { mode: 'strict', params: { x: 5 }, denyOps: ['rule'] });
    assert.equal(p.value, 5);
    assert.deepEqual(p.errors, []);
    const q = evaluate({ param: 'x' }, {}, { mode: 'strict', params: { x: 5 }, denyOps: ['param'] });
    assert.equal(q.value, null);
    assert.equal(q.errors[0].message, 'Unsupported rule operator "param".');
    const v = evaluate({ var: 'a' }, { a: 1 }, { mode: 'legacy', denyOps: [] });
    assert.equal(v.value, 1);
  });

  test('a rule key is not mistaken for a call loop when no call stack is given', () => {
    const rules = { resolve: () => null, exists: () => false };
    const r = evaluate({ rule: ['Stryker was here'] }, {}, { mode: 'strict', rules });
    assert.equal(r.errors[0].code, 'unknown_rule');
    const looped = evaluate({ rule: ['k'] }, {}, { mode: 'strict', rules, callStack: ['k'] });
    assert.equal(looped.errors[0].code, 'call_loop');
  });
});

describe('[rules] session: guard, run and finish', () => {
  test('guard returns the value, or POISON with the error recorded', () => {
    const s = openSession({ mode: 'legacy' });
    assert.equal(s.guard(() => 42), 42);
    assert.deepEqual(s.errors, []);
    assert.equal(s.stopped, false);
  });

  test('guard: a limit stop is recorded where it was raised and stops the session', () => {
    const s = openSession({ mode: 'legacy' });
    assert.equal(s.guard(() => s.ctx.stop('depth', 'too deep', '/x')), POISON);
    assert.deepEqual(s.errors, [{ code: 'limit', message: 'too deep', path: '/x', limit: 'depth' }]);
    assert.equal(s.stopped, true);
  });

  test('guard: a decimal error does not stop the session', () => {
    const s = openSession({ mode: 'legacy' });
    assert.equal(s.guard(() => { throw new DecError('limit', 'big'); }), POISON);
    assert.deepEqual(s.errors, [{ code: 'limit', message: 'limit: big', path: '' }]);
    assert.equal(s.stopped, false);
    assert.equal(s.guard(() => { throw new DecError('division_by_zero'); }), POISON);
    assert.equal(s.errors[1].code, 'division_by_zero');
    assert.equal(s.errors[1].message, 'division_by_zero');
  });

  test('guard: a RangeError from the engine is a limit when it is one, and stops the session', () => {
    const cases: [string, { limit: string; message: string }][] = [
      ['Maximum call stack size exceeded', { limit: 'depth', message: 'A value is nested too deeply to process.' }],
      ['Invalid string length', { limit: 'textBytes', message: 'A text grew past the engine limit.' }],
      ['Invalid array length', { limit: 'listItems', message: 'A list grew past the engine limit.' }],
    ];
    for (const [text, want] of cases) {
      const s = openSession({ mode: 'legacy' });
      assert.equal(s.guard(() => { throw new RangeError(text); }), POISON);
      assert.deepEqual(s.errors, [{ code: 'limit', message: want.message, path: '', limit: want.limit }]);
      assert.equal(s.stopped, true);
    }
    const other = openSession({ mode: 'legacy' });
    assert.equal(other.guard(() => { throw new RangeError('Invalid time value'); }), POISON);
    assert.deepEqual(other.errors, [{ code: 'invalid_argument', message: 'Invalid time value', path: '' }]);
    assert.equal(other.stopped, true);
  });

  test('guard: any other throw is invalid_argument and the session goes on', () => {
    const s = openSession({ mode: 'legacy' });
    assert.equal(s.guard(() => { throw new TypeError('bad thing'); }), POISON);
    assert.equal(s.guard(() => { throw 'a string'; }), POISON);
    assert.deepEqual(s.errors, [
      { code: 'invalid_argument', message: 'bad thing', path: '' },
      { code: 'invalid_argument', message: 'evaluation failed', path: '' },
    ]);
    assert.equal(s.stopped, false);
  });

  test('run does nothing once the session is stopped; finish gives null', () => {
    const s = openSession({ mode: 'legacy' });
    assert.equal(s.run(7, {}, ''), 7);
    assert.equal(s.finish(7), 7);
    s.guard(() => s.ctx.stop('ops', 'm', ''));
    assert.equal(s.stopped, true);
    assert.equal(s.run(7, {}, ''), POISON);
    assert.equal(s.finish(7), null);
    assert.equal(s.finish(POISON), null);
  });

  test('run refuses an expression over the node or depth limit before running it', () => {
    const s = openSession({ mode: 'legacy', limits: { nodes: 3 } });
    assert.equal(s.run([1, 2, 3, 4, 5], {}, '/e'), POISON);
    assert.equal(s.errors.length, 1);
    assert.equal(s.errors[0].limit, 'nodes');
    assert.equal(s.errors[0].path, '/e');
    assert.equal(s.stopped, false);
  });

  test('finish turns a failing conversion into null with the error recorded', () => {
    const s = openSession({ mode: 'legacy' });
    assert.equal(s.finish({ a: 1n, b: 2 }), null);
    assert.equal(s.errors.length, 1);
    assert.equal(s.errors[0].code, 'invalid_argument');
    assert.equal(s.errors[0].path, '');
    assert.match(s.errors[0].message, /BigInt/);
  });

  test('finish leaves a value JSON cannot print as it is', () => {
    const s = openSession({ mode: 'legacy', limits: { outputBytes: 10 } });
    const fn = () => 1;
    assert.equal(s.finish(fn), fn);
    assert.deepEqual(s.errors, []);
  });

  test('finish of a value over outputBytes: the exact error, null value', () => {
    const s = openSession({ mode: 'legacy', limits: { outputBytes: 1000 } });
    assert.equal(s.finish({ a: 'x'.repeat(1000), b: 1 }), null);
    assert.deepEqual(s.errors, [{ code: 'limit', message: 'The result is larger than 1,000 bytes (outputBytes).', path: '', limit: 'outputBytes' }]);
  });

  test('finish of a null result is never measured', () => {
    const s = openSession({ mode: 'legacy', limits: { outputBytes: 3 } });
    assert.equal(s.finish(null), null);
    assert.equal(s.finish(undefined), null);
    assert.deepEqual(s.errors, []);
  });
});

// The bound jsonUpper computes decides whether the result is serialised to be measured. Observed through
// JSON.stringify calls (counted work, not time) and the error: a reference of the documented bound (a number is at most
// 25 characters, a text at most 6 per UTF-16 unit plus quotes) must agree on every value and cap of a grid.
describe('[rules] finish: the size bound is exact and decides whether the result is serialised', () => {
  const ref = (x: unknown): number => {
    if (x === null) return 4;
    if (typeof x === 'string') return x.length * 6 + 2;
    if (typeof x === 'number') return 25;
    if (typeof x === 'boolean') return 5;
    if (Array.isArray(x)) return 2 + x.reduce((n: number, e) => n + 1 + ref(e), 0);
    return 2 + Object.keys(x as object).reduce((n, k) => n + k.length * 6 + 4 + ref((x as Record<string, unknown>)[k]), 0);
  };
  const samples: unknown[] = [
    null, 0, 12345.678, true, false, '', 'abc', '\u0001\u0001', 'é€', '\u0001'.repeat(7),
    [], [1, 2], ['\u0001', null, [true]], [[[]]], {}, { k: 1 }, { kk: '\u0002', z: [null] }, { a: { b: { c: 'x' } } },
  ];

  test('every value of the grid, at every cap up to its bound', () => {
    const real: (v: unknown) => number = (v) => utf8(JSON.stringify(v));
    let cases = 0;
    for (const x of samples) {
      for (const y of samples) {
        const value = { a: x, b: y };
        const bound = ref(value);
        for (let cap = 0; cap <= bound + 2; cap++) {
          const spy = mock.method(JSON, 'stringify');
          let r;
          try {
            r = evaluate(value, {}, { mode: 'legacy', limits: { outputBytes: cap } });
          } finally {
            const calls = spy.mock.callCount();
            spy.mock.restore();
            assert.equal(calls, bound > cap ? 1 : 0, `stringify calls for ${JSON.stringify(value)} at ${cap}`);
          }
          const over = real(value) > cap;
          assert.equal(r.errors.length, over ? 1 : 0, `${JSON.stringify(value)} at ${cap}`);
          if (over) assert.equal(r.value, null);
          if (over) assert.equal(r.errors[0].message, `The result is larger than ${cap.toLocaleString('en-US')} bytes (outputBytes).`);
          else assert.deepEqual(r.value, value);
          cases++;
        }
      }
    }
    assert.ok(cases > 5000);
  });

  test('a value that is only unprintable in the bound (a function) is serialised and left alone', () => {
    const spy = mock.method(JSON, 'stringify');
    try {
      const s = openSession({ mode: 'legacy', limits: { outputBytes: 100 } });
      const fn = () => 1;
      assert.equal(s.finish({ a: fn, b: 1 }) !== null, true);
      assert.equal(spy.mock.callCount(), 1);
    } finally {
      spy.mock.restore();
    }
  });
});
