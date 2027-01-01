// Test-only `expect(v)` shim over node:assert, so package tests on node:test read like the plan's snippets.
import assert from 'node:assert/strict';

function isSubset(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return Object.is(actual, expected);
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((e, i) => isSubset(actual[i], e));
  }
  return Object.entries(expected as Record<string, unknown>).every(
    ([k, e]) => Object.prototype.hasOwnProperty.call(actual, k) && isSubset((actual as Record<string, unknown>)[k], e),
  );
}

export function expect(actual: unknown) {
  return {
    toBe(expected: unknown) {
      assert.ok(Object.is(actual, expected), `expected ${String(actual)} to be ${String(expected)}`);
    },
    toEqual(expected: unknown) {
      // Recursive equality ignoring `undefined` own properties (Jest `toEqual` semantics) is not needed here:
      // outputs come from JSON, so strict deep equality is the stronger and simpler check.
      assert.deepStrictEqual(actual, expected);
    },
    toMatchObject(expected: object) {
      assert.ok(isSubset(actual, expected), `expected ${JSON.stringify(actual)} to match ${JSON.stringify(expected)}`);
    },
    toBeLessThan(n: number) {
      assert.ok(typeof actual === 'number' && actual < n, `expected ${String(actual)} to be less than ${n}`);
    },
    toBeUndefined() {
      assert.strictEqual(actual, undefined);
    },
    toContain(item: unknown) {
      if (typeof actual === 'string') assert.ok(actual.includes(String(item)), `expected "${actual}" to contain "${String(item)}"`);
      else if (Array.isArray(actual)) assert.ok(actual.some((a) => Object.is(a, item)), `expected array to contain ${String(item)}`);
      else assert.fail('toContain needs a string or an array');
    },
    toMatch(re: RegExp | string) {
      assert.ok(typeof actual === 'string', 'toMatch needs a string');
      assert.match(actual, typeof re === 'string' ? new RegExp(re) : re);
    },
  };
}
