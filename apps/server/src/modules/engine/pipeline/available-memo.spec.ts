import { AvailableMemo, type VersionFacts } from './available-memo';

const facts = (tag: string): VersionFacts => ({ stateKeys: new Map([[`s-${tag}`, tag]]), transitions: [] });
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

describe('[engine] AvailableMemo', () => {
  test('one load per version for the whole request; other versions load on their own', async () => {
    const memo = new AvailableMemo();
    const load = jest.fn(async () => facts('a'));
    const loadB = jest.fn(async () => facts('b'));
    const [x, y, z] = await Promise.all([memo.version('v1', load), memo.version('v1', load), memo.version('v2', loadB)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(loadB).toHaveBeenCalledTimes(1);
    expect(x).toBe(y);
    expect(z.stateKeys.get('s-b')).toBe('b');
    await memo.version('v1', load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('the run whose load failed gets the error; runs waiting on that load fall back to their own load, so none is dropped', async () => {
    const memo = new AvailableMemo();
    const first = deferred<VersionFacts>();
    const owner = memo.version('v1', () => first.promise);
    const ownLoads = [jest.fn(async () => facts('w1')), jest.fn(async () => facts('w2'))];
    const waiters = ownLoads.map((l) => memo.version('v1', l));
    first.reject(new Error('connection reset'));
    await expect(owner).rejects.toThrow('connection reset');
    const got = await Promise.all(waiters);
    expect(got.map((f) => [...f.stateKeys.values()][0])).toEqual(['w1', 'w2']);
    for (const l of ownLoads) expect(l).toHaveBeenCalledTimes(1);
  });

  test('a waiter whose own fallback load fails gets that error (only that run is dropped)', async () => {
    const memo = new AvailableMemo();
    const owner = memo.version('v1', async () => {
      throw new Error('first');
    });
    const waiter = memo.version('v1', async () => {
      throw new Error('own');
    });
    await expect(owner).rejects.toThrow('first');
    await expect(waiter).rejects.toThrow('own');
  });

  test('a rejected load is not cached: the next run of that version loads again and is then shared', async () => {
    const memo = new AvailableMemo();
    await expect(memo.version('v1', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    const retry = jest.fn(async () => facts('ok'));
    await memo.version('v1', retry);
    await memo.version('v1', retry);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  test('a waiter that joined before the failure does not re-cache: a later run shares the fresh load', async () => {
    const memo = new AvailableMemo();
    const first = deferred<VersionFacts>();
    const owner = memo.version('v1', () => first.promise);
    const waiter = memo.version('v1', async () => facts('fallback'));
    first.reject(new Error('x'));
    await expect(owner).rejects.toThrow('x');
    await waiter;
    const later = jest.fn(async () => facts('later'));
    expect((await memo.version('v1', later)).stateKeys.get('s-later')).toBe('later');
    await memo.version('v1', later);
    expect(later).toHaveBeenCalledTimes(1);
  });
});
