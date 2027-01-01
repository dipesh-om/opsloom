import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFilters, decodeSort, encodeFilters, encodeSort } from './serialize.ts';
import { decodeCompoundCursor, decodeCursor, encodeCompoundCursor, encodeCursor } from './cursor.ts';
import { decodeJson, encodeJson } from './base64url.ts';
import type { FilterClause } from './filters.ts';

describe('[query] filter and cursor serialization', () => {
  test('filters round-trip through base64url', () => {
    const f: FilterClause[] = [{ column: 'status', op: 'in', value: ['running'] }, { column: 'amount', op: 'between', value: [10, 20] }];
    const s = encodeFilters(f);
    assert.match(s, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeFilters(s), f);
  });
  test('decodeFilters rejects more than 50 clauses', () =>
    assert.throws(() => decodeFilters(encodeFilters(Array(51).fill({ column: 'a', op: 'is_empty' }))), /invalid_filter/));
  test('decodeFilters rejects garbage and unknown ops', () => {
    assert.throws(() => decodeFilters('not base64 json!'), /invalid_filter/);
    assert.throws(() => decodeFilters(encodeFilters([{ column: 'a', op: 'nope' as never }])), /invalid_filter/);
  });
  test('sort encodes as key:dir', () => {
    assert.equal(encodeSort({ column: 'amount', dir: 'desc' }), 'amount:desc');
    assert.deepEqual(decodeSort('amount:asc'), { column: 'amount', dir: 'asc' });
    for (const bad of ['amount', 'amount:up', ':asc', '']) assert.throws(() => decodeSort(bad), /invalid_filter/, bad);
  });
  test('cursor round-trips and rejects a cursor from another sort', () => {
    const c = encodeCursor({ value: null, id: 'x', sort: { column: 'amount', dir: 'asc' } });
    assert.deepEqual(decodeCursor(c, { column: 'amount', dir: 'asc' }), { value: null, id: 'x' });
    assert.throws(() => decodeCursor(c, { column: 'name', dir: 'asc' }), /invalid_cursor/);
    assert.throws(() => decodeCursor('%%%', { column: 'amount', dir: 'asc' }), /invalid_cursor/);
  });
});

describe('[query] compound cursor', () => {
  const two = [{ column: 'hub', dir: 'asc' as const }, { column: 'created_at', dir: 'desc' as const }];
  test('round-trips with the compound shape', () => {
    const c = encodeCompoundCursor({ values: ['a', null], id: 'x', sorts: two });
    assert.deepEqual(decodeJson(c), { v: ['a', null], id: 'x', s: 'hub:asc,created_at:desc' });
    assert.deepEqual(decodeCompoundCursor(c, two), { values: ['a', null], id: 'x' });
  });
  test('encodeCompoundCursor refuses values and sorts of different lengths', () => {
    assert.throws(() => encodeCompoundCursor({ values: ['a'], id: 'x', sorts: two }), /must match/);
    assert.throws(() => encodeCompoundCursor({ values: ['a', 1, 2], id: 'x', sorts: two }), /must match/);
  });
  test('[query] compound cursor s mismatch', () => {
    const one = encodeCursor({ value: 'a', id: 'x', sort: two[0]! });
    assert.throws(() => decodeCompoundCursor(one, two), /invalid_cursor/);
    const c = encodeCompoundCursor({ values: ['a', 1], id: 'x', sorts: two });
    assert.throws(() => decodeCursor(c, two[0]!), /invalid_cursor/);
    assert.throws(() => decodeCompoundCursor(c, [two[1]!, two[0]!]), /invalid_cursor/);
    assert.throws(() => decodeCompoundCursor(c, [two[0]!]), /invalid_cursor/);
  });
  test('v must be an array of exactly sorts.length items; garbage is refused', () => {
    const s = 'hub:asc,created_at:desc';
    assert.throws(() => decodeCompoundCursor(encodeJson({ v: ['a'], id: 'x', s }), two), /invalid_cursor/);
    assert.throws(() => decodeCompoundCursor(encodeJson({ v: 'a', id: 'x', s }), two), /invalid_cursor/);
    assert.throws(() => decodeCompoundCursor(encodeJson({ v: ['a', 1], id: '', s }), two), /invalid_cursor/);
    assert.throws(() => decodeCompoundCursor('%%%', two), /invalid_cursor/);
  });
});
