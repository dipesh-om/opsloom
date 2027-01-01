import { isObject } from './is-object';

describe('[platform] isObject', () => {
  test('accepts plain objects, class instances and Dates; rejects null, arrays and primitives', () => {
    expect([{}, { a: 1 }, new Date(), new Map(), Object.create(null)].map(isObject)).toEqual([true, true, true, true, true]);
    expect([null, undefined, [], [1], 'a', 0, 1, true, () => 1].map(isObject)).toEqual([false, false, false, false, false, false, false, false, false]);
  });
});
