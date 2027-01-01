import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { RESERVED_SQL_WORDS, reservedKeyReason } from './physical-keys.ts';
describe('[tables] reserved physical keys', () => {

  for (const [kind, key, why] of [
    ['column', 'version', 'fixed'], ['column', 'ctid', 'fixed'], ['column', 'xmin', 'fixed'], ['column', 'tableoid', 'fixed'], ['column', 'row_no', 'fixed'], ['column', '_x', 'pattern'], ['column', 'select', 'sql_word'],
    ['column', 'user', 'sql_word'], ['column', 'left', 'sql_word'], ['column', 'd_x', 'prefix'], ['column', 'n_x', 'prefix'],
    ['table', 's_x', 'prefix'], ['table', 'ix_x', 'prefix'], ['column', 'a'.repeat(64), 'pattern'], ['column', 'constructor', 'constructor'],
    ['table', 'pg_x', 'prefix'], ['column', 'uk_x', 'prefix'], ['table', 'ik_x', 'prefix'], ['table', 'r_trips', 'prefix'], ['column', 'r_x', 'prefix'], ['table', 'Order', 'pattern'],
  ] as const) {
    test(`${kind} ${key.slice(0, 12)} -> ${why}`, () => assert.equal(reservedKeyReason(kind, key), why));
  }
  for (const ok of ['name', 'region', 'rate', 'status', 'amount', 'type', 'value', 'position']) {
    test(`ok ${ok}`, () => assert.equal(reservedKeyReason('column', ok), null));
  }
  test('RESERVED_SQL_WORDS sorted, frozen, covers the spec words', () => {
    assert.deepEqual([...RESERVED_SQL_WORDS].sort(), [...RESERVED_SQL_WORDS]);
    assert.ok(Object.isFrozen(RESERVED_SQL_WORDS));
    for (const w of ['user', 'order', 'group', 'limit', 'table', 'column', 'select', 'check', 'left', 'join', 'inner']) {
      assert.ok(RESERVED_SQL_WORDS.includes(w), w);
    }
  });
});
