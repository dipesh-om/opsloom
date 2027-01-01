import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './evaluate.ts';

describe('[rules] traces', () => {
  test('each sub-expression with its value', () => {
    const r = evaluate({ '*': [{ '+': [{ var: 'km' }, { param: 'free' }] }, { param: 'rate' }] }, { km: 185 }, { mode: 'strict', params: { free: 15, rate: 5 }, trace: true });
    assert.deepEqual(r.nodes!.map((n) => [n.path, n.value]), [['/*/0/+/0', 185], ['/*/0/+/1', 15], ['/*/0', 200], ['/*/1', 5], ['', 1000]]);
    assert.deepEqual(r.nodes!.map((n) => n.op), ['var', 'param', '+', 'param', '*']);
  });
  test('no trace unless asked', () => assert.equal(evaluate({ '+': [1, 2] }, {}, { mode: 'strict' }).nodes, undefined));
  test('values are JSON: numbers, texts, lists; a failed node is null', () => {
    const r = evaluate({ cat: [{ var: 's' }, { round: [{ '/': [1, 3] }, 2] }] }, { s: 'a' }, { mode: 'strict', trace: true });
    assert.deepEqual(r.nodes!.map((n) => n.value), ['a', 0.3333333333333333, 0.33, 'a0.33']);
    const e = evaluate({ '+': [{ '/': [1, 0] }, 1] }, {}, { mode: 'strict', trace: true });
    assert.equal(e.nodes![0].value, null);
    assert.deepEqual(JSON.parse(JSON.stringify(r.nodes!)).length, 4);
  });
  test('list operators trace each element visit', () => {
    const r = evaluate({ map: [{ var: 'xs' }, { '*': [{ var: '' }, 2] }] }, { xs: [1, 2] }, { mode: 'strict', trace: true });
    assert.deepEqual(r.nodes!.filter((n) => n.op === '*').map((n) => [n.path, n.value]), [['/map/1', 2], ['/map/1', 4]]);
    assert.deepEqual(r.nodes![r.nodes!.length - 1].value, [2, 4]);
  });
  test('trace volume is capped at 5,000 nodes plus one truncation node', () => {
    const r = evaluate({ map: [{ var: 'xs' }, { '+': [{ var: '' }, 1] }] }, { xs: Array(4000).fill(1) }, { mode: 'strict', trace: true });
    assert.equal(r.nodes!.length, 5001);
    assert.equal(r.nodes![5000].op, '…truncated');
    assert.equal(r.nodes!.filter((n) => n.op === '…truncated').length, 1);
    assert.equal((r.value as unknown[]).length, 4000);
  });
  test('text is a string (filled by the printer in a later task)', () => {
    const r = evaluate({ '+': [1, 2] }, {}, { mode: 'strict', trace: true });
    assert.equal(typeof r.nodes![0].text, 'string');
  });
});
