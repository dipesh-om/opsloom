import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chance, hash32, idFor, int, logNormal, mulberry32, pick, shuffled, split, streamRng, weighted } from './prng.mjs';

const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('[testing] bulk prng', () => {
  test('mulberry32: same seed, same stream; different seed, different stream; floats in [0, 1)', () => {
    const a = mulberry32(42), b = mulberry32(42), c = mulberry32(43);
    const xs = Array.from({ length: 50 }, a), ys = Array.from({ length: 50 }, b), zs = Array.from({ length: 50 }, c);
    assert.deepEqual(xs, ys);
    assert.notDeepEqual(xs, zs);
    assert.ok(xs.every((x) => x >= 0 && x < 1));
  });

  test('int is inclusive on both ends; pick and chance behave', () => {
    const r = mulberry32(1);
    const seen = new Set(Array.from({ length: 500 }, () => int(r, 3, 6)));
    assert.deepEqual([...seen].sort(), [3, 4, 5, 6]);
    assert.ok(['a', 'b', 'c'].includes(pick(r, ['a', 'b', 'c'])));
    assert.throws(() => pick(r, []), /empty/);
    const hits = Array.from({ length: 4000 }, () => chance(r, 0.25)).filter(Boolean).length;
    assert.ok(Math.abs(hits / 4000 - 0.25) < 0.03);
  });

  test('weighted follows the weights (and never picks a zero weight)', () => {
    const r = mulberry32(7);
    const n = { a: 0, b: 0, c: 0 };
    for (let i = 0; i < 10000; i++) n[weighted(r, [['a', 6], ['b', 4], ['c', 0]])]++;
    assert.equal(n.c, 0);
    assert.ok(Math.abs(n.a / 10000 - 0.6) < 0.03);
    assert.throws(() => weighted(r, [['a', 0]]), /no positive/);
  });

  test('logNormal: median near the median, clamped to [min, max]', () => {
    const r = mulberry32(9);
    const xs = Array.from({ length: 5001 }, () => logNormal(r, 7, 0.8, 0.5, 60)).sort((a, b) => a - b);
    assert.ok(Math.abs(xs[2500] - 7) < 0.6, `median ${xs[2500]}`);
    assert.ok(xs[0] >= 0.5 && xs[xs.length - 1] <= 60);
  });

  test('split sums to the total by largest remainder; shuffled keeps the elements', () => {
    assert.deepEqual(split(10, [1, 1, 1]), [4, 3, 3]);
    assert.equal(split(1000, [3, 5, 7, 11]).reduce((a, b) => a + b, 0), 1000);
    assert.deepEqual(split(0, [1, 2]), [0, 0]);
    assert.deepEqual(shuffled(mulberry32(3), [1, 2, 3, 4, 5]).sort(), [1, 2, 3, 4, 5]);
  });

  test('streamRng: streams of one seed are independent and repeatable', () => {
    assert.equal(streamRng(5, 'x')(), streamRng(5, 'x')());
    assert.notEqual(streamRng(5, 'x')(), streamRng(5, 'y')());
    assert.notEqual(hash32('a'), hash32('b'));
  });

  test('idFor: UUIDv7 layout, deterministic, unique per (seed, table, i), ordered by i within a table', () => {
    const id = idFor(42, 'dps', 0);
    assert.match(id, UUID7);
    assert.equal(id, idFor(42, 'dps', 0));
    assert.notEqual(id, idFor(43, 'dps', 0));
    assert.notEqual(id, idFor(42, 'vehicles', 0));
    const ids = Array.from({ length: 100_000 }, (_, i) => idFor(42, 'dps', i));
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.every((x) => UUID7.test(x)));
    assert.deepEqual([...ids].sort(), ids);
  });
});
