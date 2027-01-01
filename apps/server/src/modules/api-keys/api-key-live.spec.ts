import { ApiKeyAuthService, type ApiKeyRow, type ApiKeyStore } from './api-key-auth.service';
import { generateApiKey } from './api-key.format';

// MIG1-T2: `isLiveKey` (the pre-check for the bulk body limit) charges the address only for a credential that is wrong, never for a valid key that lacks the scope.

const T0 = Date.parse('2026-10-06T10:00:00Z');

function setup(scopes: string[], over: Partial<ApiKeyRow> = {}) {
  const key = generateApiKey('test');
  const row: ApiKeyRow = {
    id: '0198f2a0-0000-7000-8000-000000000001', workspaceId: 'aaaaaaaa-0000-0000-0000-000000000001', name: 'imp', keyHash: key.hash, scopes,
    expiresAt: new Date(T0 + 86_400_000), revokedAt: null, workspaceStatus: 'active', requireSignature: false, signingSealed: null, ...over,
  };
  const store: ApiKeyStore = { lookup: async (p) => (p === key.prefix ? [row] : []), touch: async () => {}, recordFailure: async () => {}, verifyAndRecord: async () => 'ok' };
  const svc = new ApiKeyAuthService(store, { now: () => T0, ipFailureBurst: 2, cacheMax: 0 });
  return { svc, key };
}
const unsigned = { method: 'POST', target: '/x', body: Buffer.from('{}'), timestamp: undefined, signature: undefined };

describe('[security] isLiveKey and the address failure budget', () => {
  test('a valid key without migration:write answers false and is not charged to the address', async () => {
    const { svc, key } = setup(['leads:write']);
    for (let i = 0; i < 6; i++) expect(await svc.isLiveKey(key.key, '9.9.9.9')).toBe(false);
    // the budget (burst 2) is untouched: the same key still authenticates from that address
    await expect(svc.authenticate(key.key, 'r', '9.9.9.9', unsigned)).resolves.toMatchObject({ scopes: ['leads:write'] });
  });

  test('a key with migration:write is live', async () => {
    const { svc, key } = setup(['migration:write']);
    expect(await svc.isLiveKey(key.key, '9.9.9.9')).toBe(true);
  });

  test('with scopes given, a key holding one of them is live and a migration:write-only key is not', async () => {
    const config = setup(['config:plan']);
    expect(await config.svc.isLiveKey(config.key.key, '7.7.7.7', ['config:plan', 'config:apply'])).toBe(true);
    expect(await config.svc.isLiveKey(config.key.key, '7.7.7.7')).toBe(false); // the default stays migration:write
    const mig = setup(['migration:write']);
    expect(await mig.svc.isLiveKey(mig.key.key, '7.7.7.7', ['config:plan', 'config:apply'])).toBe(false);
  });

  test.each([
    ['a wrong secret', (k: ReturnType<typeof generateApiKey>) => `${k.key.slice(0, -4)}AAAA`, {}],
    ['a revoked key', (k: ReturnType<typeof generateApiKey>) => k.key, { revokedAt: new Date(T0 - 1000) }],
    ['an expired key', (k: ReturnType<typeof generateApiKey>) => k.key, { expiresAt: new Date(T0 - 1000) }],
    ['a malformed key', () => 'wb_nope', {}],
  ])('%s answers false and is charged to the address', async (_n, raw, over) => {
    const { svc, key } = setup(['migration:write'], over);
    for (let i = 0; i < 3; i++) expect(await svc.isLiveKey(raw(key), '8.8.8.8')).toBe(false);
    // burst 2 is spent: even the real key is now throttled from this address
    if (Object.keys(over).length === 0 && raw(key) !== key.key) await expect(svc.authenticate(key.key, 'r', '8.8.8.8', unsigned)).rejects.toBeDefined();
  });
});
