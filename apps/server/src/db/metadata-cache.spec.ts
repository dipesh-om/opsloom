import { MetadataCache, metadataVersion, registerTx, txWorkspace } from './metadata-cache';
import { MetadataListener } from './metadata-listener';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const T1 = '33333333-3333-4333-8333-333333333333';

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** A cache whose invalidation channel is up (what a process with a connected listener has). */
const mk = (o: ConstructorParameters<typeof MetadataCache>[0] = {}): MetadataCache => new MetadataCache({ ttlMs: 1000, listenerRequired: false, ...o });
const fill = (c: MetadataCache, ws: string, id: string, value: unknown, version = 1): boolean => c.put(ws, 'table', id, version, value);

/** A transaction stand-in answering `private.metadata_state` (kysely `sql` reads `executeQuery` from the executor). */
function fakeTx(state: { version: string; dirty: boolean } | undefined, calls: string[] = []): never {
  return {
    getExecutor: () => ({
      transformQuery: (n: unknown) => n,
      compileQuery: (_n: unknown, id: unknown) => ({ query: {}, queryId: id, sql: 'metadata_state', parameters: [] }),
      executeQuery: async (q: { sql: string }) => {
        calls.push(q.sql);
        return { rows: state ? [state] : [] };
      },
      withConnectionProvider: () => undefined,
    }),
  } as never;
}

describe('[platform] MetadataCache (per-process metadata cache)', () => {
  test('a stored value is returned as a clone, never the shared object', () => {
    const c = mk();
    const original = { cols: [{ key: 'a' }] };
    fill(c, WS_A, T1, original);
    original.cols.push({ key: 'mutated-after-put' });
    const first = c.get<typeof original>(WS_A, 'table', T1, 1)!;
    expect(first.cols).toHaveLength(1);
    first.cols.push({ key: 'mutated-after-get' });
    expect(c.get<typeof original>(WS_A, 'table', T1, 1)!.cols).toHaveLength(1);
  });

  test('a hit needs the exact metadata version: an entry filled at an older (or newer) version is a miss', () => {
    const c = mk();
    fill(c, WS_A, T1, 'v', 5);
    expect(c.get(WS_A, 'table', T1, 5)).toBe('v');
    expect(c.get(WS_A, 'table', T1, 6)).toBeUndefined(); // a commit bumped the version: the revoke/DDL is seen at once
    expect(c.get(WS_A, 'table', T1, 5)).toBeUndefined(); // and the stale entry was dropped
    fill(c, WS_A, T1, 'v', 7);
    expect(c.get(WS_A, 'table', T1, 6)).toBeUndefined();
  });

  test('stale populate race: data read before a commit but stored with the version read before it never matches the new version', () => {
    const c = mk();
    const versionAtBegin = 10; // the reader fetched the version, then read the (old) data, and a writer committed meanwhile
    fill(c, WS_A, T1, 'old data', versionAtBegin);
    const versionNow = 11;
    expect(c.get(WS_A, 'table', T1, versionNow)).toBeUndefined();
  });

  test('tenant isolation: workspace A never answers a lookup of workspace B, even for the same table id and key', () => {
    const c = mk();
    fill(c, WS_A, T1, 'a-secret');
    expect(c.get(WS_B, 'table', T1, 1)).toBeUndefined();
    fill(c, WS_B, T1, 'b-value');
    expect(c.get(WS_A, 'table', T1, 1)).toBe('a-secret');
    expect(c.get(WS_B, 'table', T1, 1)).toBe('b-value');
    expect(c.get(null, 'table', T1, 1)).toBeUndefined();
  });

  test('tenant isolation: a hit is re-verified against the requested workspace by the caller predicate (a mislabelled entry is dropped)', () => {
    const c = mk();
    fill(c, WS_A, T1, { workspaceId: WS_B }); // an entry whose content belongs to another workspace
    expect(c.get<{ workspaceId: string }>(WS_A, 'table', T1, 1, (v) => v.workspaceId === WS_A)).toBeUndefined();
    expect(c.size).toBe(0);
  });

  test('invalidating one workspace leaves the other workspace cached', () => {
    const c = mk();
    fill(c, WS_A, T1, 'a');
    fill(c, WS_B, T1, 'b');
    c.invalidate(WS_A);
    expect(c.get(WS_A, 'table', T1, 1)).toBeUndefined();
    expect(c.get(WS_B, 'table', T1, 1)).toBe('b');
  });

  test('TTL: an entry expires after ttlMs (injected clock)', () => {
    const k = clock();
    const c = mk({ now: k.now, ttlMs: 500 });
    fill(c, WS_A, T1, 'v');
    k.advance(499);
    expect(c.get(WS_A, 'table', T1, 1)).toBe('v');
    k.advance(2);
    expect(c.get(WS_A, 'table', T1, 1)).toBeUndefined();
  });

  test('kill switch: ttl 0 never stores or serves', () => {
    const c = mk({ ttlMs: 0 });
    expect(fill(c, WS_A, T1, 'v')).toBe(false);
    expect(c.get(WS_A, 'table', T1, 1)).toBeUndefined();
    expect(c.active).toBe(false);
    const d = mk({ ttlMs: 1000 });
    fill(d, WS_A, T1, 'v');
    d.configure({ ttlMs: 0 });
    expect(d.size).toBe(0);
  });

  test('a version-independent kind (immutable schema name) is stored with any and served with any', () => {
    const c = mk();
    c.put(WS_A, 'schema', WS_A, 'any', 'data_x');
    expect(c.get(WS_A, 'schema', WS_A, 'any')).toBe('data_x');
  });

  test('cross-process: a wb_metadata notification of another process drops the workspace; a bad payload clears everything', () => {
    const processB = mk();
    fill(processB, WS_A, T1, 'v');
    fill(processB, WS_B, T1, 'w');
    processB.receive(WS_A);
    expect(processB.get(WS_A, 'table', T1, 1)).toBeUndefined();
    expect(processB.get(WS_B, 'table', T1, 1)).toBe('w');
    processB.receive('');
    expect(processB.get(WS_B, 'table', T1, 1)).toBeUndefined();
  });

  test('listener loss: a cache that requires the listener is off until it is up (default), off again when it drops, and flushed on reconnect', () => {
    const c = new MetadataCache({ ttlMs: 1000 }); // listenerRequired defaults to true: fail closed from the start
    expect(c.active).toBe(false);
    expect(fill(c, WS_A, T1, 'v')).toBe(false);
    c.listenerUp();
    expect(fill(c, WS_A, T1, 'v')).toBe(true);
    c.listenerDown();
    expect(c.active).toBe(false);
    expect(c.get(WS_A, 'table', T1, 1)).toBeUndefined();
    c.listenerUp();
    expect(c.get(WS_A, 'table', T1, 1)).toBeUndefined(); // anything missed while it was down: cleared on reconnect
  });

  test('the listener refuses a transaction-pooler URL and is a no-op without a URL (the cache then never serves)', async () => {
    expect(() => new MetadataListener('postgres://u:p@127.0.0.1:6543/postgres')).toThrow(/session-mode/);
    const c = new MetadataCache({ ttlMs: 1000 });
    const l = new MetadataListener(undefined, c);
    l.start();
    expect(c.active).toBe(false);
    await l.stop();
  });

  test('bounded size: the least recently used entry is evicted', () => {
    const c = mk({ maxEntries: 2 });
    fill(c, WS_A, 'a', 1);
    fill(c, WS_A, 'b', 2);
    expect(c.get(WS_A, 'table', 'a', 1)).toBe(1); // a is now the most recently used
    fill(c, WS_A, 'c', 3);
    expect(c.get(WS_A, 'table', 'b', 1)).toBeUndefined();
    expect(c.get(WS_A, 'table', 'a', 1)).toBe(1);
    expect(c.get(WS_A, 'table', 'c', 1)).toBe(3);
  });

  test('single flight: concurrent misses at one version share one load; a failed leader makes followers load for themselves', async () => {
    const c = mk();
    let loads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async () => {
      loads++;
      await gate;
      return { n: 1 };
    };
    const all = [c.single(WS_A, 'table', T1, 4, slow), c.single(WS_A, 'table', T1, 4, slow), c.single(WS_A, 'table', T1, 4, slow)];
    release();
    const [a, b] = await Promise.all(all);
    expect(loads).toBe(1);
    expect(a).toEqual({ n: 1 });
    expect(a).not.toBe(b); // followers get clones

    let calls = 0;
    const failing = async () => {
      calls++;
      throw new Error('boom');
    };
    const leader = c.single(WS_A, 'table', T1, 5, failing);
    const follower = c.single(WS_A, 'table', T1, 5, async () => 'own');
    await expect(leader).rejects.toThrow('boom');
    await expect(follower).resolves.toBe('own');
    expect(calls).toBe(1);
  });

  test('a transaction registers its workspace; an unregistered one has none', () => {
    const tx = {};
    expect(txWorkspace(tx)).toBeNull();
    registerTx(tx, { workspaceId: WS_A });
    expect(txWorkspace(tx)).toBe(WS_A);
  });

  // PQ-LEAK-1: the count cap alone let a dev server hold thousands of wide table definitions, and entries that expired
  // were only dropped when somebody asked for that exact key again.
  test('PQ-LEAK-1: expired entries are dropped by a later put, even if nobody reads them again', () => {
    const k = clock();
    const c = mk({ now: k.now, ttlMs: 1000 });
    for (let i = 0; i < 20; i++) fill(c, WS_A, `t${i}`, { i });
    expect(c.size).toBe(20);
    k.advance(2000);
    fill(c, WS_B, 'fresh', { fresh: true });
    expect(c.size).toBe(1);
    expect(c.get(WS_B, 'table', 'fresh', 1)).toEqual({ fresh: true });
  });

  test('PQ-LEAK-1: a value that cannot be sized is refused, not thrown', () => {
    const c = mk();
    expect(fill(c, WS_A, 'big', { n: 10n })).toBe(false);
    expect(c.size).toBe(0);
  });

  test('PQ-LEAK-1: the total size of the entries is bounded, oldest first; one value over the whole budget is not stored', () => {
    const c = mk({ maxBytes: 1000 });
    const v = (n: string) => ({ pad: n.repeat(400) });
    expect(fill(c, WS_A, 'a', v('a'))).toBe(true);
    expect(fill(c, WS_A, 'b', v('b'))).toBe(true);
    expect(fill(c, WS_A, 'c', v('c'))).toBe(true);
    expect(c.bytes).toBeLessThanOrEqual(1000);
    expect(c.get(WS_A, 'table', 'a', 1)).toBeUndefined(); // the oldest went first
    expect(c.get(WS_A, 'table', 'c', 1)).toEqual(v('c'));
    expect(fill(c, WS_A, 'huge', { pad: 'x'.repeat(5000) })).toBe(false);
    expect(c.get(WS_A, 'table', 'c', 1)).toEqual(v('c')); // a refused value evicts nothing
    c.invalidate(WS_A);
    expect(c.bytes).toBe(0);
  });
});

describe('[platform] metadataVersion (one statement per lookup)', () => {
  test('returns the committed version, and null (bypass) for a dirty transaction, a disabled/not-up cache or no workspace', async () => {
    const calls: string[] = [];
    const c = mk();
    expect(await metadataVersion(fakeTx({ version: '42', dirty: false }, calls), WS_A, c)).toBe(42);
    expect(calls).toHaveLength(1);
    expect(await metadataVersion(fakeTx({ version: '42', dirty: true }, calls), WS_A, c)).toBeNull(); // wrote metadata itself
    expect(await metadataVersion(fakeTx(undefined, calls), WS_A, c)).toBeNull();
    expect(await metadataVersion(fakeTx({ version: '1', dirty: false }, calls), null, c)).toBeNull(); // no actor / no workspace
    expect(await metadataVersion(fakeTx({ version: '1', dirty: false }, calls), WS_A, mk({ ttlMs: 0 }))).toBeNull();
    expect(await metadataVersion(fakeTx({ version: '1', dirty: false }, calls), WS_A, new MetadataCache({ ttlMs: 1000 }))).toBeNull(); // listener not up
    expect(calls).toHaveLength(3); // only the first three reached the database
  });
});
