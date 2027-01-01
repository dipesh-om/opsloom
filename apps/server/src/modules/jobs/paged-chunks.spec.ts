import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { pagedChunks, type PagedChunksOptions } from './paged-chunks';

// the advisory-lock statement is the only thing the helper runs on `tx`: a tx whose executor records it and answers no rows
const makeTx = (onQuery: () => void = () => undefined): Transaction<DB> => {
  const executor = {
    transformQuery: (n: unknown) => n,
    compileQuery: () => ({ sql: '', parameters: [] }),
    executeQuery: async () => (onQuery(), { rows: [] }),
    withConnectionProvider() { return this; },
    withPlugins() { return this; },
    withPlugin() { return this; },
    withoutPlugins() { return this; },
    adapter: {},
    plugins: [],
  };
  return { getExecutor: () => executor } as unknown as Transaction<DB>;
};
const tx = makeTx();

function setup(over: Partial<PagedChunksOptions> = {}) {
  const log: string[] = [];
  const locked: string[] = [];
  const opts: PagedChunksOptions = {
    tableId: 't',
    chunks: [['a', 'b'], ['c'], ['d']],
    run: async (fn) => fn(tx),
    isCurrent: async () => true,
    writeChunk: async (_tx, ids) => {
      log.push(`write ${ids.join('')}`);
      return ids.includes('b') ? ['b'] : [];
    },
    onLastChunk: async (_tx, frozen) => void log.push(`last [${frozen.join('')}]`),
    handOff: async (_tx, last) => void log.push(`handoff ${last}`),
    auditStale: async () => void log.push('stale'),
    locked,
    now: () => 0,
    startedAt: 0,
    budgetMs: 1000,
    signal: new AbortController().signal,
    hooks: { beforeChunk: async (ids) => void log.push(`before ${ids.join('')}`), afterChunk: async (ids) => void log.push(`after ${ids.join('')}`) },
    ...over,
  };
  return { opts, log, locked };
}

describe('[engine] pagedChunks', () => {
  test('runs every chunk in order with the hooks, calls onLastChunk only on the last, and collects committed skipped ids', async () => {
    const { opts, log, locked } = setup();
    await pagedChunks(opts);
    expect(log).toEqual(['before ab', 'write ab', 'after ab', 'before c', 'write c', 'after c', 'before d', 'write d', 'last []', 'after d']);
    expect(locked).toEqual(['b']);
  });

  test('out of time before chunk k>0: hands off from the last finished id; the first chunk always runs', async () => {
    let t = 0;
    const { opts, log } = setup({ now: () => t });
    const write = opts.writeChunk;
    opts.writeChunk = async (x, ids) => ((t += 2000), write(x, ids));
    await pagedChunks(opts);
    expect(log.filter((l) => !l.startsWith('before') && !l.startsWith('after'))).toEqual(['write ab', 'handoff b']);
  });

  test('an aborted signal hands off the same way', async () => {
    const ac = new AbortController();
    const { opts, log } = setup({ signal: ac.signal, hooks: { afterChunk: async () => ac.abort() } });
    await pagedChunks(opts);
    expect(log).toEqual(['write ab', 'handoff b']);
  });

  test('a stale message writes nothing more and audits the already-found locked rows; a stale hand-off audits too', async () => {
    const a = setup({ isCurrent: async () => false });
    await pagedChunks(a.opts);
    expect(a.log).toEqual(['before ab', 'stale']);

    let t = 0;
    let calls = 0;
    const b = setup({ now: () => t, isCurrent: async () => ++calls === 1, writeChunk: async () => (t += 2000, []) });
    await pagedChunks(b.opts);
    expect(b.log).toEqual(['before ab', 'after ab', 'stale']);
  });

  test('onLastChunk gets the current chunk\'s skipped ids while `locked` still holds only earlier committed chunks', async () => {
    let seen: { frozen: string[]; locked: string[] } | null = null;
    const { opts, locked } = setup({
      chunks: [['x'], ['b']],
      writeChunk: async (_tx, ids) => (ids[0] === 'x' ? ['x'] : ['b']),
      onLastChunk: async (_tx, frozen) => void (seen = { frozen: [...frozen], locked: [...locked] }),
    });
    await pagedChunks(opts);
    expect(seen).toEqual({ frozen: ['b'], locked: ['x'] });
    expect(locked).toEqual(['x', 'b']);
  });

  test('a chunk that throws pushes nothing to `locked`, skips afterChunk and rejects to the caller', async () => {
    const { opts, log, locked } = setup({
      writeChunk: async (_tx, ids) => {
        if (ids[0] === 'c') throw new Error('boom');
        return ['b'];
      },
    });
    await expect(pagedChunks(opts)).rejects.toThrow('boom');
    expect(locked).toEqual(['b']); // the first chunk committed
    expect(log).toEqual(['before ab', 'after ab', 'before c']);
  });

  test('stale at a later chunk, after earlier chunks committed, audits and stops', async () => {
    let calls = 0;
    const { opts, log, locked } = setup({ isCurrent: async () => ++calls <= 1, writeChunk: async () => ['b'] });
    await pagedChunks(opts);
    expect(log).toEqual(['before ab', 'after ab', 'before c', 'stale']);
    expect(locked).toEqual(['b']);
  });

  test('the shared lock statement runs before isCurrent in every transaction', async () => {
    const order: string[] = [];
    const { opts } = setup({
      chunks: [['a']],
      run: async (fn) => fn(makeTx(() => order.push('lock'))),
      isCurrent: async () => (order.push('current'), true),
    });
    await pagedChunks(opts);
    expect(order.slice(0, 2)).toEqual(['lock', 'current']);
  });
});
