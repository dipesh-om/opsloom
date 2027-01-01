import { PlatformError } from '../../common/errors';
import { followingColumns, MAX_FOLLOWERS_PER_LEVEL, type Follower } from './rule-recompute.service';

/** usages: [followed rule, follower]. */
const graph = (edges: [string, string, string][]) => async (ids: string[]): Promise<Follower[]> =>
  edges.filter(([r]) => ids.includes(r)).map(([, kind, consumerId]) => ({ kind, consumerId }));

describe('[rules] followingColumns', () => {
  test('a column that follows the rule directly', async () => {
    expect(await followingColumns('km', graph([['km', 'column', 'c1']]))).toEqual(['c1']);
  });
  test('through a rule that follows it, breadth first', async () => {
    const g = graph([['km', 'rule', 'fuel'], ['fuel', 'column', 'c1'], ['km', 'column', 'c2'], ['fuel', 'rule', 'trip'], ['trip', 'column', 'c3']]);
    expect((await followingColumns('km', g)).sort()).toEqual(['c1', 'c2', 'c3']);
  });
  test('nothing follows: nothing to recompute; other consumer kinds are ignored', async () => {
    expect(await followingColumns('km', graph([['km', 'sync', 's1']]))).toEqual([]);
  });
  test('a loop terminates, the starting rule included', async () => {
    const g = graph([['a', 'rule', 'b'], ['b', 'rule', 'a'], ['b', 'column', 'c1'], ['a', 'rule', 'a']]);
    expect(await followingColumns('a', g)).toEqual(['c1']);
  });
  test('a column that follows through two paths is listed once', async () => {
    const g = graph([['a', 'rule', 'b'], ['a', 'rule', 'c'], ['b', 'column', 'c1'], ['c', 'column', 'c1']]);
    expect(await followingColumns('a', g)).toEqual(['c1']);
  });
  test('a level with more followers than one query reads is refused (409 too_many_rules), never silently cut short', async () => {
    const wide = async (): Promise<Follower[]> => Array.from({ length: MAX_FOLLOWERS_PER_LEVEL + 1 }, (_, i) => ({ kind: 'column', consumerId: `c${i}` }));
    const err = await followingColumns('km', wide).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'too_many_rules' } });
  });
});
