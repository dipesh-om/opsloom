import { dedupeRefs, MAX_USAGES_PER_CONSUMER } from './usages';

describe('[rules] dedupeRefs', () => {
  test('one row per (path, rule): the first wins; order is kept', () => {
    const r = dedupeRefs([
      { ruleKey: 'a', path: '/x', pin: null },
      { ruleKey: 'a', path: '/x', pin: 2 },
      { ruleKey: 'b', path: '/x', pin: null },
      { ruleKey: 'a', path: '/y', pin: 1 },
    ]);
    expect(r).toEqual([
      { ruleKey: 'a', path: '/x', pin: null },
      { ruleKey: 'b', path: '/x', pin: null },
      { ruleKey: 'a', path: '/y', pin: 1 },
    ]);
  });
  test('the cap is a sane number', () => expect(MAX_USAGES_PER_CONSUMER).toBe(500));
});
