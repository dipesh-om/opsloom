import { runPostCommit, type PostCommit } from './post-commit';

describe('[platform] runPostCommit', () => {
  it('runs each entry in order and reports ok', async () => {
    const seen: string[] = [];
    const list: PostCommit[] = ['a', 'b'].map((name) => ({ name, run: async () => void seen.push(name) }));
    expect(await runPostCommit(list)).toEqual([
      { name: 'a', ok: true },
      { name: 'b', ok: true },
    ]);
    expect(seen).toEqual(['a', 'b']);
  });

  it('records a failing entry, still runs the rest and never throws', async () => {
    const seen: string[] = [];
    const list: PostCommit[] = [
      { name: 'first', run: async () => void seen.push('first') },
      { name: 'bad', run: async () => { throw new Error('boom'); } },
      { name: 'last', run: async () => void seen.push('last') },
    ];
    const out = await runPostCommit(list);
    expect(seen).toEqual(['first', 'last']);
    expect(out).toEqual([
      { name: 'first', ok: true },
      { name: 'bad', ok: false, error: 'Error' },
      { name: 'last', ok: true },
    ]);
  });

  it('accepts an empty list and a non-Error rejection', async () => {
    expect(await runPostCommit([])).toEqual([]);
    const out = await runPostCommit([{ name: 'x', run: () => Promise.reject('plain') }]);
    expect(out).toEqual([{ name: 'x', ok: false, error: 'error' }]);
  });

  it('reports a code or name, never the message', async () => {
    const withCode = Object.assign(new Error('secret value 42'), { code: 'ddl_lock_timeout' });
    const out = await runPostCommit([{ name: 'a', run: () => Promise.reject(withCode) }, { name: 'b', run: () => Promise.reject(new TypeError('secret value 43')) }]);
    expect(out).toEqual([{ name: 'a', ok: false, error: 'ddl_lock_timeout' }, { name: 'b', ok: false, error: 'TypeError' }]);
  });
});
