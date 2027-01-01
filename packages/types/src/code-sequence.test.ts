import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CODE_SEQUENCE_PATTERNS, codeToIndex, indexToCode } from './code-sequence.ts';

const LAST_INDEX = 26 ** 4 * 9999;

describe('[types] code sequence', () => {
  test('round_trips_first_last_and_rollover', () => {
    assert.deepEqual([...CODE_SEQUENCE_PATTERNS], ['AAAA0000']);
    assert.equal(codeToIndex('AAAA0001'), 1);
    assert.equal(indexToCode(1), 'AAAA0001');
    assert.equal(indexToCode(9999), 'AAAA9999');
    assert.equal(codeToIndex('AAAA9999'), 9999);
    // the digits restart at 0001 and the letters step from the right
    assert.equal(indexToCode(10000), 'AAAB0001');
    assert.equal(codeToIndex('AAAB0001'), 10000);
    // Z carries to A on the letter to its left
    assert.equal(indexToCode(25 * 9999 + 1), 'AAAZ0001');
    assert.equal(indexToCode(26 * 9999 + 1), 'AABA0001');
    assert.equal(codeToIndex('AABA0001'), 26 * 9999 + 1);
    assert.equal(indexToCode(LAST_INDEX), 'ZZZZ9999');
    assert.equal(codeToIndex('ZZZZ9999'), LAST_INDEX);
    for (const i of [1, 2, 9998, 9999, 10000, 10001, 19998, 19999, 20000, 123_456_789, LAST_INDEX - 1, LAST_INDEX]) {
      assert.equal(codeToIndex(indexToCode(i)), i, String(i));
    }
    // the import order case: AAAB0005 sits after AAAA0002
    assert.ok(codeToIndex('AAAB0005') > codeToIndex('AAAA0002'));
    assert.equal(indexToCode(codeToIndex('AAAB0005') + 1), 'AAAB0006');
  });

  test('indexToCode refuses an index outside 1 to ZZZZ9999 with RangeError', () => {
    assert.throws(() => indexToCode(LAST_INDEX + 1), RangeError);
    assert.throws(() => indexToCode(0), RangeError);
    assert.throws(() => indexToCode(-1), RangeError);
    assert.throws(() => indexToCode(1.5), RangeError);
    assert.throws(() => indexToCode(Number.NaN), RangeError);
  });

  test('rejects_bad_codes', () => {
    for (const bad of ['AAA0001', 'AAAA0000', 'aaaa0001', 'AAAA00001', 'AAAA 001', 'AAA10001', 'AAAA-001', '', ' AAAA0001', 'AAAA0001 ', 'ÀAAA0001']) {
      assert.throws(() => codeToIndex(bad), RangeError, JSON.stringify(bad));
    }
  });

  test('RangeError messages never echo the value', () => {
    assert.throws(() => codeToIndex('zz-secret-value'), (e: Error) => e instanceof RangeError && !e.message.includes('secret'));
    assert.throws(() => indexToCode(123456789012345), (e: Error) => e instanceof RangeError && !e.message.includes('123456789012345'));
  });
});
