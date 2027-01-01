// the real module object (not an interop copy), so the spy sees the call from the code under test
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodeCrypto = require('node:crypto') as typeof import('node:crypto');
import { API_KEY_CACHE_TTL_MS, ApiKeyAuthService, type ApiKeyAuthOptions, type ApiKeyFailure, type ApiKeyRow, type ApiKeyStore } from './api-key-auth.service';
import { generateApiKey } from './api-key.format';

const noSignatures = async (): Promise<'ok'> => {
  throw new Error('no signing in this spec');
};
const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const T0 = Date.parse('2026-10-06T10:00:00Z');

interface Fixture {
  svc: ApiKeyAuthService;
  rows: ApiKeyRow[];
  lookups: string[];
  touches: string[];
  failures: ApiKeyFailure[];
  clock: { now: number };
  key: ReturnType<typeof generateApiKey>;
  row: ApiKeyRow;
}

function setup(over: Partial<ApiKeyRow> = {}): Fixture {
  const key = generateApiKey('test');
  const row: ApiKeyRow = {
    id: '0198f2a0-0000-7000-8000-000000000001', workspaceId: WS, name: 'crm', keyHash: key.hash, scopes: ['leads:write'],
    expiresAt: new Date(T0 + 86_400_000), revokedAt: null, workspaceStatus: 'active', requireSignature: false, signingSealed: null, ...over,
  };
  const rows = [row];
  const lookups: string[] = [];
  const touches: string[] = [];
  const failures: ApiKeyFailure[] = [];
  const clock = { now: T0 };
  const store: ApiKeyStore = {
    lookup: async (prefix) => (lookups.push(prefix), rows.filter((r) => key.prefix === prefix && r === row)),
    touch: async (_ws, id) => void touches.push(id),
    recordFailure: async (f) => void failures.push(f), verifyAndRecord: noSignatures,
  };
  return { svc: new ApiKeyAuthService(store, { now: () => clock.now }), rows, lookups, touches, failures, clock, key, row };
}

const fail = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string; status: number }) => e);

describe('[security] ApiKeyAuthService (FF4)', () => {
  test('a valid key resolves to a principal bound to the key workspace', async () => {
    const f = setup();
    await expect(f.svc.authenticate(f.key.key, 'r1')).resolves.toEqual({ id: f.row.id, prefix: f.key.prefix, workspaceId: WS, name: 'crm', scopes: ['leads:write'] });
  });

  test('wrong, unknown, malformed, revoked and expired keys all fail with the same generic 401 (no oracle)', async () => {
    const wrong = setup();
    const other = generateApiKey('test');
    const revoked = setup({ revokedAt: new Date(T0 - 1000) });
    const expired = setup({ expiresAt: new Date(T0 - 1000) });
    const unknown = setup();
    const errs = await Promise.all([
      fail(wrong.svc.authenticate(`wb_test_${wrong.key.prefix}_${other.secret}`, 'r')),
      fail(unknown.svc.authenticate(other.key, 'r')),
      fail(unknown.svc.authenticate('wb_test_garbage', 'r')),
      fail(unknown.svc.authenticate('wb_', 'r')),
      fail(revoked.svc.authenticate(revoked.key.key, 'r')),
      fail(expired.svc.authenticate(expired.key.key, 'r')),
    ]);
    for (const e of errs) expect(e).toMatchObject({ code: 'unauthenticated', message: 'Invalid API key', status: 401 });
    expect(new Set(errs.map((e) => JSON.stringify({ c: e?.code, m: e?.message }))).size).toBe(1);
  });

  test('the environment tag is part of the key: a live key is refused on a test instance and the other way round', async () => {
    const f = setup();
    const live = `wb_live_${f.key.prefix}_${f.key.secret}`;
    await expect(f.svc.authenticate(live, 'r')).rejects.toMatchObject({ code: 'unauthenticated', message: 'Invalid API key' });
    const prod = new ApiKeyAuthService({ lookup: async () => [f.row], touch: async () => {}, recordFailure: async () => {}, verifyAndRecord: noSignatures }, { now: () => T0, env: 'live' });
    await expect(prod.authenticate(f.key.key, 'r')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(prod.authenticate(live, 'r')).resolves.toMatchObject({ id: f.row.id });
  });

  test('a suspended workspace is 403 workspace_suspended; a workspace being deleted is the generic 401', async () => {
    const s = setup({ workspaceStatus: 'suspended' });
    await expect(s.svc.authenticate(s.key.key, 'r')).rejects.toMatchObject({ code: 'workspace_suspended' });
    const d = setup({ workspaceStatus: 'deleting' });
    await expect(d.svc.authenticate(d.key.key, 'r')).rejects.toMatchObject({ code: 'unauthenticated', message: 'Invalid API key' });
  });

  test('the secret is compared with crypto.timingSafeEqual on every request, cached or not', async () => {
    const f = setup();
    const spy = jest.spyOn(nodeCrypto, 'timingSafeEqual');
    try {
      await f.svc.authenticate(f.key.key, 'r');
      await f.svc.authenticate(f.key.key, 'r');
      expect(f.lookups).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('a wrong secret is still refused while the row is cached', async () => {
    const f = setup();
    await f.svc.authenticate(f.key.key, 'r');
    await expect(f.svc.authenticate(`wb_test_${f.key.prefix}_${generateApiKey('test').secret}`, 'r')).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  describe('verification cache (at most 30 s) and instant revoke', () => {
    test('the cache window is at most 30 s', () => expect(API_KEY_CACHE_TTL_MS).toBeLessThanOrEqual(30_000));

    test('within the window the database is not asked again; after it, it is', async () => {
      const f = setup();
      await f.svc.authenticate(f.key.key, 'r');
      f.clock.now += API_KEY_CACHE_TTL_MS - 1;
      await f.svc.authenticate(f.key.key, 'r');
      expect(f.lookups).toHaveLength(1);
      f.clock.now += 2;
      await f.svc.authenticate(f.key.key, 'r');
      expect(f.lookups).toHaveLength(2);
    });

    test('revoke is effective on this instance at once: evict(prefix) drops the cached row', async () => {
      const f = setup();
      await f.svc.authenticate(f.key.key, 'r');
      f.row.revokedAt = new Date(f.clock.now);
      f.svc.evict(f.key.prefix);
      await expect(f.svc.authenticate(f.key.key, 'r')).rejects.toMatchObject({ code: 'unauthenticated' });
    });

    test('other instances see a revoke after the cache window at the latest', async () => {
      const f = setup();
      await f.svc.authenticate(f.key.key, 'r');
      f.row.revokedAt = new Date(f.clock.now);
      f.clock.now += API_KEY_CACHE_TTL_MS + 1;
      await expect(f.svc.authenticate(f.key.key, 'r')).rejects.toMatchObject({ code: 'unauthenticated' });
    });

    test('expiry is checked against the clock on every request, even from the cache', async () => {
      const f = setup({ expiresAt: new Date(T0 + 5_000) });
      await f.svc.authenticate(f.key.key, 'r');
      f.clock.now += 6_000;
      expect(f.lookups).toHaveLength(1);
      await expect(f.svc.authenticate(f.key.key, 'r')).rejects.toMatchObject({ code: 'unauthenticated' });
    });

    test('unknown prefixes are negatively cached briefly, so garbage cannot amplify database lookups', async () => {
      const f = setup();
      const other = generateApiKey('test');
      for (let i = 0; i < 5; i++) await fail(f.svc.authenticate(other.key, 'r'));
      expect(f.lookups).toHaveLength(1);
    });

    test('a hash collision on the prefix is resolved by the secret', async () => {
      const key = generateApiKey('test');
      const mine = { id: 'id-mine', workspaceId: WS, name: 'a', keyHash: key.hash, scopes: ['rows:read'], expiresAt: new Date(T0 + 1e9), revokedAt: null, workspaceStatus: 'active', requireSignature: false, signingSealed: null } satisfies ApiKeyRow;
      const decoy = { ...mine, id: 'id-decoy', keyHash: generateApiKey('test').hash };
      const svc = new ApiKeyAuthService({ lookup: async () => [decoy, mine], touch: async () => {}, recordFailure: async () => {}, verifyAndRecord: noSignatures }, { now: () => T0 });
      await expect(svc.authenticate(key.key, 'r')).resolves.toMatchObject({ id: 'id-mine' });
    });
  });

  describe('last_used_at', () => {
    test('is touched at most once a minute per key, and never blocks or breaks auth', async () => {
      const f = setup();
      for (let i = 0; i < 5; i++) await f.svc.authenticate(f.key.key, 'r');
      expect(f.touches).toEqual([f.row.id]);
      f.clock.now += 61_000;
      await f.svc.authenticate(f.key.key, 'r');
      expect(f.touches).toHaveLength(2);
    });

    test('a failing touch does not fail the request', async () => {
      const f = setup();
      const svc = new ApiKeyAuthService({ lookup: async () => [f.row], touch: async () => { throw new Error('db down'); }, recordFailure: async () => {}, verifyAndRecord: noSignatures }, { now: () => f.clock.now });
      await expect(svc.authenticate(f.key.key, 'r')).resolves.toMatchObject({ id: f.row.id });
    });
  });

  describe('failed-auth audit', () => {
    test('is coalesced and throttled: a flood of bad secrets is one audit write', async () => {
      const f = setup();
      for (let i = 0; i < 100; i++) await fail(f.svc.authenticate(`wb_test_${f.key.prefix}_${generateApiKey('test').secret}`, 'r'));
      expect(f.failures.length).toBeLessThanOrEqual(1);
      expect(f.failures[0]).toMatchObject({ reason: 'bad_secret', keyId: f.row.id, workspaceId: WS });
    });

    test('attacker-chosen prefixes cannot open new audit buckets', async () => {
      const f = setup();
      for (let i = 0; i < 100; i++) await fail(f.svc.authenticate(generateApiKey('test').key, 'r'));
      for (let i = 0; i < 100; i++) await fail(f.svc.authenticate(`junk-${i}`, 'r'));
      expect(f.failures.length).toBeLessThanOrEqual(2);
      const coalesce = f.failures.map((x) => x.coalesceKey);
      expect(new Set(coalesce).size).toBe(coalesce.length);
      for (const x of f.failures) expect(x.keyId).toBeNull();
    });

    test('a later window writes again (revoked / expired use too)', async () => {
      const f = setup({ revokedAt: new Date(T0 - 1) });
      await fail(f.svc.authenticate(f.key.key, 'r'));
      f.clock.now += 61_000;
      f.svc.evict(f.key.prefix);
      await fail(f.svc.authenticate(f.key.key, 'r'));
      expect(f.failures.map((x) => x.reason)).toEqual(['revoked', 'revoked']);
    });

    test('never carries the secret or the raw key', async () => {
      const f = setup();
      const bad = generateApiKey('test');
      await fail(f.svc.authenticate(`wb_test_${f.key.prefix}_${bad.secret}`, 'r'));
      await fail(f.svc.authenticate(bad.key, 'r'));
      const dump = JSON.stringify(f.failures);
      expect(dump).not.toContain(bad.secret);
      expect(dump).not.toContain(f.key.secret);
      expect(dump).not.toContain(bad.key);
    });

    test('a failing audit write does not change the answer', async () => {
      const f = setup();
      const svc = new ApiKeyAuthService({ lookup: async () => [], touch: async () => {}, recordFailure: async () => { throw new Error('db down'); }, verifyAndRecord: noSignatures }, { now: () => f.clock.now });
      await expect(svc.authenticate(f.key.key, 'r')).rejects.toMatchObject({ code: 'unauthenticated', message: 'Invalid API key' });
    });
  });
});

describe('[security] pre-authentication abuse limits (FF4 review): unauthenticated callers cannot turn requests into database work', () => {
  function multi(opts: Omit<ApiKeyAuthOptions, 'now'> = {}) {
    const clock = { now: T0 };
    const byPrefix = new Map<string, ApiKeyRow[]>();
    const lookups: string[] = [];
    const gate: { wait: Promise<void> | null } = { wait: null };
    const store: ApiKeyStore = {
      lookup: async (prefix) => {
        lookups.push(prefix);
        if (gate.wait) await gate.wait;
        return byPrefix.get(prefix) ?? [];
      },
      touch: async () => {},
      recordFailure: async () => {}, verifyAndRecord: noSignatures,
    };
    const svc = new ApiKeyAuthService(store, { now: () => clock.now, ...opts });
    const mint = () => {
      const key = generateApiKey('test');
      byPrefix.set(key.prefix, [{ id: `id-${key.prefix}`, workspaceId: WS, name: 'k', keyHash: key.hash, scopes: ['rows:read'], expiresAt: new Date(T0 + 1e9), revokedAt: null, workspaceStatus: 'active', requireSignature: false, signingSealed: null }]);
      return key;
    };
    const junk = () => generateApiKey('test').key; // well-formed, unknown prefix
    return { svc, clock, lookups, mint, junk, gate };
  }
  const code = (p: Promise<unknown>) => fail(p).then((e) => e?.code);

  test('cache eviction is oldest-first (LRU), never a wholesale clear', async () => {
    const f = multi({ cacheMax: 3 });
    const [a, b, c, d] = [f.mint(), f.mint(), f.mint(), f.mint()] as const;
    for (const k of [a, b, c]) await f.svc.authenticate(k.key, 'r');
    await f.svc.authenticate(a.key, 'r'); // a is now the most recently used; b the oldest
    await f.svc.authenticate(d.key, 'r'); // evicts b only
    f.lookups.length = 0;
    for (const k of [a, c, d]) await f.svc.authenticate(k.key, 'r');
    expect(f.lookups).toEqual([]);
    await f.svc.authenticate(b.key, 'r');
    expect(f.lookups).toEqual([b.prefix]);
  });

  test('a flood of unknown prefixes cannot evict a hot key from the cache', async () => {
    const f = multi({ cacheMax: 50, ipFailureBurst: 10_000, lookupBurst: 10_000 });
    const hot = f.mint();
    await f.svc.authenticate(hot.key, 'r');
    for (let i = 0; i < 200; i++) {
      await code(f.svc.authenticate(f.junk(), 'r', '203.0.113.1'));
      if (i % 10 === 0) await f.svc.authenticate(hot.key, 'r'); // the client keeps using its key
    }
    f.lookups.length = 0;
    await f.svc.authenticate(hot.key, 'r');
    expect(f.lookups).toEqual([]);
  });

  test('cache-miss lookups have a per-process budget; once spent: 429 rate_limited and no database work', async () => {
    const f = multi({ lookupBurst: 3, lookupRefillPerSecond: 1, ipFailureBurst: 10_000 });
    for (let i = 0; i < 3; i++) expect(await code(f.svc.authenticate(f.junk(), 'r'))).toBe('unauthenticated');
    expect(f.lookups).toHaveLength(3);
    const err = await fail(f.svc.authenticate(f.junk(), 'r'));
    expect(err).toMatchObject({ code: 'rate_limited', status: 429 });
    expect(f.lookups).toHaveLength(3);
    f.clock.now += 2_000; // refills
    expect(await code(f.svc.authenticate(f.junk(), 'r'))).toBe('unauthenticated');
    expect(f.lookups).toHaveLength(4);
  });

  test('an exhausted lookup budget does not lock out valid keys that are cached', async () => {
    const f = multi({ lookupBurst: 2, lookupRefillPerSecond: 0, ipFailureBurst: 10_000 });
    const good = f.mint();
    await f.svc.authenticate(good.key, 'r'); // 1 lookup
    await code(f.svc.authenticate(f.junk(), 'r')); // 2: budget spent
    expect(await code(f.svc.authenticate(f.junk(), 'r'))).toBe('rate_limited');
    for (let i = 0; i < 20; i++) await expect(f.svc.authenticate(good.key, 'r')).resolves.toMatchObject({ workspaceId: WS });
  });

  test('concurrent cache-miss lookups are capped', async () => {
    const f = multi({ maxConcurrentLookups: 2, lookupBurst: 1000, ipFailureBurst: 10_000 });
    let release!: () => void;
    f.gate.wait = new Promise<void>((r) => (release = r));
    const inflight = [f.svc.authenticate(f.junk(), 'r'), f.svc.authenticate(f.junk(), 'r')].map(code);
    expect(await code(f.svc.authenticate(f.junk(), 'r'))).toBe('rate_limited');
    expect(f.lookups).toHaveLength(2);
    release();
    expect(await Promise.all(inflight)).toEqual(['unauthenticated', 'unauthenticated']);
    f.gate.wait = null;
    expect(await code(f.svc.authenticate(f.junk(), 'r'))).toBe('unauthenticated'); // the slots were freed
  });

  test('per-IP failure limit applies before the lookup: an IP that keeps failing is refused with no database work, other IPs are not', async () => {
    const f = multi({ ipFailureBurst: 3, ipFailuresPerMinute: 3, lookupBurst: 1000 });
    for (let i = 0; i < 3; i++) expect(await code(f.svc.authenticate(f.junk(), 'r', '198.51.100.7'))).toBe('unauthenticated');
    expect(f.lookups).toHaveLength(3);
    expect(await code(f.svc.authenticate(f.junk(), 'r', '198.51.100.7'))).toBe('rate_limited');
    expect(f.lookups).toHaveLength(3);
    expect(await code(f.svc.authenticate(f.junk(), 'r', '198.51.100.8'))).toBe('unauthenticated');
    f.clock.now += 60_000;
    expect(await code(f.svc.authenticate(f.junk(), 'r', '198.51.100.7'))).toBe('unauthenticated');
  });

  test('a valid key still works from an IP that has used up its failure budget (cached), and successes are free', async () => {
    const f = multi({ ipFailureBurst: 2, ipFailuresPerMinute: 1, lookupBurst: 1000 });
    const good = f.mint();
    await f.svc.authenticate(good.key, 'r', '198.51.100.9');
    await code(f.svc.authenticate(f.junk(), 'r', '198.51.100.9'));
    await code(f.svc.authenticate(f.junk(), 'r', '198.51.100.9'));
    expect(await code(f.svc.authenticate(f.junk(), 'r', '198.51.100.9'))).toBe('rate_limited');
    for (let i = 0; i < 10; i++) await expect(f.svc.authenticate(good.key, 'r', '198.51.100.9')).resolves.toMatchObject({ workspaceId: WS });
  });

  test('IPv6 callers are limited by their /64', async () => {
    const f = multi({ ipFailureBurst: 2, ipFailuresPerMinute: 1, lookupBurst: 1000 });
    await code(f.svc.authenticate(f.junk(), 'r', '2001:db8:1:2::1'));
    await code(f.svc.authenticate(f.junk(), 'r', '2001:db8:1:2::2'));
    expect(await code(f.svc.authenticate(f.junk(), 'r', '2001:db8:1:2::3'))).toBe('rate_limited');
  });
});
