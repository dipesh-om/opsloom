// Track R: second round of decimal.ts mutant-killing tests. The negative edge of the "fits a double" fast path in
// Dec.make (a coefficient of -2^53 or below must take the exact BigInt path: normalised, and digit-limited).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Dec, DecError, MAX_DIGITS } from './decimal.ts';

describe('[rules] decimal mutants2: large negative coefficients', () => {
  test('a negative coefficient past 2^53 is normalised like a positive one', () => {
    const neg = Dec.from(-123456789n * 10n ** 30n);
    assert.equal(neg.c, -123456789n);
    assert.equal(neg.s, -30);
    const pos = Dec.from(123456789n * 10n ** 30n);
    assert.equal(pos.c, 123456789n);
    assert.equal(pos.s, -30);
    const tens = Dec.from(-(10n ** 40n));
    assert.equal(tens.c, -1n);
    assert.equal(tens.s, -40);
  });

  test('a negative coefficient past 2^53 still obeys the digit limit', () => {
    const over = -(10n ** BigInt(MAX_DIGITS) + 1n); // MAX_DIGITS + 1 significant digits
    assert.throws(() => Dec.from(over), (e: unknown) => e instanceof DecError && e.code === 'limit');
    const ok = -(10n ** BigInt(MAX_DIGITS - 1) + 1n);
    assert.equal(Dec.from(ok).c, ok);
  });

  test('small negative coefficients and the exact -2^53 boundary are unchanged', () => {
    assert.equal(Dec.from(-1200n).c, -12n);
    assert.equal(Dec.from(-1200n).s, -2);
    const edge = -9007199254740992n;
    assert.equal(Dec.from(edge).c, edge);
    assert.equal(Dec.from(edge * 10n).c, edge);
    assert.equal(Dec.from(edge * 10n).s, -1);
  });
});
