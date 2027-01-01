// Track R: exact assertions for the TraceRecorder (admit, record, the shared tally, the truncation node and the lazy text).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TraceRecorder, TRACE_CAP, type TraceTally } from './trace.ts';
import { POISON } from './values.ts';

const TRUNCATED = { path: '', op: '…truncated', text: '', value: null };
const weigh = (v: unknown) => String(v).length;

describe('[rules] trace recorder: admit', () => {
  test('counts the node and its weight in the shared tally', () => {
    const tally: TraceTally = { nodes: 0, spent: 0 };
    const t = new TraceRecorder(undefined, { weigh, bytes: 100 }, tally);
    assert.equal(t.admit(3), true);
    assert.deepEqual(tally, { nodes: 1, spent: 3 });
    assert.equal(t.admit(4), true);
    assert.deepEqual(tally, { nodes: 2, spent: 7 });
    assert.deepEqual(t.nodes, []);
  });

  test('the node cap is exceeded by one node, not met', () => {
    const tally: TraceTally = { nodes: TRACE_CAP - 2, spent: 0 };
    const t = new TraceRecorder(undefined, undefined, tally);
    assert.equal(t.admit(0), true); // TRACE_CAP - 1
    assert.equal(t.admit(0), true); // TRACE_CAP: still room
    assert.deepEqual(t.nodes, []);
    assert.equal(t.admit(0), false); // TRACE_CAP + 1
    assert.deepEqual(t.nodes, [TRUNCATED]);
  });

  test('the byte budget is exceeded by one byte, not met; a recorder without a budget has none', () => {
    const t = new TraceRecorder(undefined, { weigh, bytes: 10 }, { nodes: 0, spent: 0 });
    assert.equal(t.admit(10), true);
    assert.deepEqual(t.nodes, []);
    assert.equal(t.admit(1), false);
    assert.deepEqual(t.nodes, [TRUNCATED]);
    const free = new TraceRecorder(undefined, undefined, { nodes: 0, spent: 0 });
    assert.equal(free.admit(1e9), true);
    assert.deepEqual(free.nodes, []);
  });

  test('after the truncation node nothing is admitted or counted again', () => {
    const tally: TraceTally = { nodes: 0, spent: 0 };
    const t = new TraceRecorder(undefined, { weigh, bytes: 5 }, tally);
    assert.equal(t.admit(6), false);
    assert.deepEqual(tally, { nodes: 1, spent: 6 });
    assert.equal(t.admit(1), false);
    assert.equal(t.admit(0), false);
    assert.deepEqual(tally, { nodes: 1, spent: 6 });
    assert.deepEqual(t.nodes, [TRUNCATED]);
  });

  test('the node cap alone truncates even when the budget has room, and the budget alone when the cap has room', () => {
    const a = new TraceRecorder(undefined, { weigh, bytes: 1e9 }, { nodes: TRACE_CAP, spent: 0 });
    assert.equal(a.admit(0), false);
    assert.deepEqual(a.nodes, [TRUNCATED]);
    const b = new TraceRecorder(undefined, { weigh, bytes: 5 }, { nodes: 0, spent: 5 });
    assert.equal(b.admit(1), false);
    assert.deepEqual(b.nodes, [TRUNCATED]);
  });
});

describe('[rules] trace recorder: record', () => {
  test('a node has its path, op, value and counts once in the tally', () => {
    const tally: TraceTally = { nodes: 0, spent: 0 };
    const t = new TraceRecorder(undefined, undefined, tally);
    t.record('/a', '+', { '+': [1, 2] }, 3);
    assert.deepEqual(t.nodes, [{ path: '/a', op: '+', text: '', value: 3 }]);
    assert.deepEqual(tally, { nodes: 1, spent: 0 });
    t.record('/b', 'var', {}, POISON);
    assert.deepEqual(t.nodes[1], { path: '/b', op: 'var', text: '', value: null });
    assert.deepEqual(tally, { nodes: 2, spent: 0 });
  });

  test('without a printer the text is a plain empty string, as an ordinary property', () => {
    const t = new TraceRecorder();
    t.record('', 'x', {}, 1);
    const d = Object.getOwnPropertyDescriptor(t.nodes[0], 'text')!;
    assert.equal(d.value, '');
    assert.equal(d.get, undefined);
    assert.equal(t.nodes[0].text, '');
  });

  test('with a printer the text is printed on first read, once, and can be overwritten', () => {
    const seen: unknown[] = [];
    const t = new TraceRecorder((e) => {
      seen.push(e);
      return `p${seen.length}`;
    });
    const expr = { x: 1 };
    t.record('', 'x', expr, 1);
    t.record('/1', 'y', { y: 2 }, 2);
    assert.deepEqual(seen, []);
    const [n0, n1] = t.nodes;
    assert.equal(n0.text, 'p1');
    assert.equal(n0.text, 'p1');
    assert.deepEqual(seen, [expr]);
    n1.text = 'mine';
    assert.equal(n1.text, 'mine');
    assert.equal(seen.length, 1);
    const d = Object.getOwnPropertyDescriptor(n0, 'text')!;
    assert.equal(d.enumerable, true);
    assert.equal(d.configurable, true);
    assert.equal(Reflect.deleteProperty(n0, 'text'), true);
    assert.ok(Object.keys(JSON.parse(JSON.stringify(n1))).includes('text'));
  });

  test('the value of a node is a plain copy', () => {
    const t = new TraceRecorder();
    t.record('', 'x', {}, { a: [1] });
    assert.deepEqual(t.nodes[0].value, { a: [1] });
  });

  test('the weight of each value is added to the budget; a failed node weighs nothing and the weigher is not asked', () => {
    const tally: TraceTally = { nodes: 0, spent: 0 };
    const asked: unknown[] = [];
    const t = new TraceRecorder(undefined, { weigh: (v) => (asked.push(v), 7), bytes: 100 }, tally);
    t.record('', 'a', {}, 'abc');
    assert.deepEqual(tally, { nodes: 1, spent: 7 });
    t.record('', 'b', {}, POISON);
    assert.deepEqual(tally, { nodes: 2, spent: 7 });
    assert.deepEqual(asked, ['abc']);
  });

  test('without a budget nothing is weighed and no byte limit applies', () => {
    const tally: TraceTally = { nodes: 0, spent: 1e9 };
    const t = new TraceRecorder(undefined, undefined, tally);
    t.record('', 'a', {}, 'abc');
    assert.equal(t.nodes.length, 1);
    assert.equal(tally.spent, 1e9);
  });

  test('the byte budget truncates once the weighed values pass it: one node, then nothing', () => {
    const t = new TraceRecorder(undefined, { weigh, bytes: 5 }, { nodes: 0, spent: 0 });
    t.record('', 'a', {}, 12345); // 5 bytes: at the budget, fine
    assert.equal(t.nodes.length, 1);
    t.record('', 'b', {}, 1); // 6 > 5
    assert.deepEqual(t.nodes.slice(1), [TRUNCATED]);
    t.record('', 'c', {}, 1);
    assert.equal(t.nodes.length, 2);
  });

  test('the node cap truncates at exactly TRACE_CAP recorded nodes, with or without an explicit tally', () => {
    const t = new TraceRecorder();
    for (let i = 0; i < TRACE_CAP; i++) t.record('', 'a', {}, 1);
    assert.equal(t.nodes.length, TRACE_CAP);
    t.record('', 'a', {}, 1);
    assert.equal(t.nodes.length, TRACE_CAP + 1);
    assert.deepEqual(t.nodes[TRACE_CAP], TRUNCATED);
    t.record('', 'a', {}, 1);
    assert.equal(t.nodes.length, TRACE_CAP + 1);
  });

  test('a truncated recorder admits nothing and records nothing', () => {
    const t = new TraceRecorder(undefined, { weigh, bytes: 0 }, { nodes: 0, spent: 0 });
    t.record('', 'a', {}, 1);
    assert.deepEqual(t.nodes, [TRUNCATED]);
    t.record('', 'b', {}, 1);
    assert.equal(t.admit(0), false);
    assert.deepEqual(t.nodes, [TRUNCATED]);
  });
});
