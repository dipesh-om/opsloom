import { createHmac } from 'node:crypto';
import { ApiKeyAuthService, type ApiKeyFailure, type ApiKeyRow, type ApiKeyStore, type SignedRequest } from './api-key-auth.service';
import { generateApiKey } from './api-key.format';
import { generateSigningSecret, SIGNATURE_WINDOW_SECONDS, signRequest, signingString } from './api-key.signature';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const T0 = Date.parse('2026-10-06T10:00:00Z');
const SECRET = generateSigningSecret();
const BODY = Buffer.from('{"lead":"a"}');
const TARGET = '/v1/leads?x=1';

interface Fixture {
  svc: ApiKeyAuthService;
  key: ReturnType<typeof generateApiKey>;
  row: ApiKeyRow;
  failures: ApiKeyFailure[];
  opened: number;
  /** A second service over the same store (another instance: its own memory, the same database). */
  instance: () => ApiKeyAuthService;
  clock: { now: number };
  req: (over?: Partial<SignedRequest>) => SignedRequest;
}

function setup(over: Partial<ApiKeyRow> = {}, opts: { ipFailureBurst?: number } = {}): Fixture {
  const key = generateApiKey('test');
  const row: ApiKeyRow = {
    id: '0198f2a0-0000-7000-8000-000000000001', workspaceId: WS, name: 'crm', keyHash: key.hash, scopes: ['leads:write'],
    expiresAt: new Date(T0 + 86_400_000), revokedAt: null, workspaceStatus: 'active',
    requireSignature: false, signingSealed: Buffer.from('sealed'), ...over,
  };
  const failures: ApiKeyFailure[] = [];
  const clock = { now: T0 };
  const f = { opened: 0 } as Fixture;
  const recorded = new Set<string>();
  const store: ApiKeyStore = {
    lookup: async (prefix) => (prefix === key.prefix ? [row] : []),
    touch: async () => {},
    recordFailure: async (x) => void failures.push(x),
    // the database: one shared set, the primary key of api_key_signatures
    verifyAndRecord: async (r, _id, sig, _exp, check) => {
      f.opened++;
      if (!check(Buffer.from(SECRET, 'utf8'))) return 'invalid';
      const k = `${r.id}:${sig.toString('hex')}`;
      if (recorded.has(k)) return 'replayed';
      recorded.add(k);
      return 'ok';
    },
  };
  const instance = () => new ApiKeyAuthService(store, { now: () => clock.now, ...opts });
  const svc = instance();
  const ts = () => String(Math.floor(clock.now / 1000));
  return Object.assign(f, {
    svc, instance, key, row, failures, clock,
    req: (o: Partial<SignedRequest> = {}): SignedRequest => {
      const t = o.timestamp ?? ts();
      return { method: 'POST', target: TARGET, body: BODY, timestamp: t, signature: signRequest(SECRET, t, 'POST', TARGET, BODY), ...o };
    },
  });
}

const fail = (p: Promise<unknown>) => p.then(() => null, (e: { code: string; message: string; status: number }) => e);
const GENERIC = { code: 'unauthenticated', message: 'Invalid API key', status: 401 };
const unsigned = (f: Fixture): SignedRequest => ({ method: 'POST', target: TARGET, body: BODY, timestamp: undefined, signature: undefined });

describe('[security] API key request signing (FF4 3/3)', () => {
  test('the canonical string is v1, timestamp, method, target and body, newline separated, and the secret is the HMAC key', () => {
    expect(signingString('1790000000', 'POST', '/a?b=1', Buffer.from('xyz')).toString('utf8')).toBe('v1\n1790000000\nPOST\n/a?b=1\nxyz');
    const sig = signRequest(SECRET, '1790000000', 'POST', '/a?b=1', Buffer.from('xyz'));
    expect(sig).toBe(`sha256=${createHmac('sha256', SECRET).update('v1\n1790000000\nPOST\n/a?b=1\nxyz').digest('hex')}`);
    expect(SIGNATURE_WINDOW_SECONDS).toBe(300);
    expect(SECRET).toMatch(/^wbs_[A-Za-z0-9_-]{43}$/);
  });

  test('the documented worked example (docs/reference/features/security.md) is reproduced', () => {
    const sig = signRequest('wbs_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG', '1790000000', 'POST', '/v1/workspaces/5b1f0c2e-0000-7000-8000-000000000001/forms?source=crm', Buffer.from('{"name":"Asha"}'));
    expect(sig).toBe('sha256=e3689d7413bc3962fd71ad41eb1c402bfc577a1882b7392cf07338857f95e8f5');
  });

  test('a valid signature on a required key passes; the same on an optional key passes', async () => {
    for (const requireSignature of [true, false]) {
      const f = setup({ requireSignature });
      await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req())).resolves.toMatchObject({ id: f.row.id });
    }
  });

  test('a required key without a signature is the generic 401', async () => {
    const f = setup({ requireSignature: true });
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', unsigned(f)))).toMatchObject(GENERIC);
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1'))).toMatchObject(GENERIC);
    expect(f.failures[0]?.reason).toBe('signature_missing');
  });

  test('an optional key without a signature passes (and never opens the secret)', async () => {
    const f = setup();
    await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', unsigned(f))).resolves.toMatchObject({ id: f.row.id });
    expect(f.opened).toBe(0);
  });

  test('an optional key with a present but wrong signature is refused, never ignored', async () => {
    const f = setup();
    const bad = `sha256=${'0'.repeat(64)}`;
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req({ signature: bad })))).toMatchObject(GENERIC);
    expect(f.failures[0]?.reason).toBe('signature_invalid');
  });

  test('a signature header on a key that has no signing secret is refused (it cannot be verified)', async () => {
    const f = setup({ signingSealed: null });
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req()))).toMatchObject(GENERIC);
  });

  test('a signature over another body, path, method or timestamp is refused', async () => {
    const f = setup({ requireSignature: true });
    const ts = String(Math.floor(T0 / 1000));
    const cases: Partial<SignedRequest>[] = [
      { body: Buffer.from('{"lead":"b"}') },
      { target: '/v1/other?x=1' },
      { target: '/v1/leads?x=2' },
      { method: 'PUT' },
      { signature: signRequest(SECRET, String(Number(ts) + 1), 'POST', TARGET, BODY) },
      { signature: signRequest(generateSigningSecret(), ts, 'POST', TARGET, BODY) },
    ];
    for (const c of cases) expect({ c, e: await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req(c))) }).toMatchObject({ e: GENERIC });
  });

  test('the timestamp window is 5 minutes in both directions (edges inclusive)', async () => {
    const f = setup({ requireSignature: true });
    const at = (deltaS: number) => String(Math.floor(T0 / 1000) + deltaS);
    for (const d of [-301, 301, -3600, 3600]) {
      const t = at(d);
      expect({ d, e: await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req({ timestamp: t, signature: signRequest(SECRET, t, 'POST', TARGET, BODY) }))) }).toMatchObject({ e: GENERIC });
    }
    expect(f.failures.some((x) => x.reason === 'signature_stale')).toBe(true);
    for (const d of [-300, 300]) {
      const g = setup({ requireSignature: true });
      const t = at(d);
      await expect(g.svc.authenticate(g.key.key, 'r', '1.1.1.1', g.req({ timestamp: t, signature: signRequest(SECRET, t, 'POST', TARGET, BODY) }))).resolves.toMatchObject({ id: g.row.id });
    }
  });

  test('malformed headers are the generic 401 (no throw of another kind)', async () => {
    const f = setup({ requireSignature: true });
    const good = f.req();
    const sig = good.signature as string;
    const cases: Partial<SignedRequest>[] = [
      { signature: sig.replace('sha256=', '') },
      { signature: sig.replace('sha256=', 'sha1=') },
      { signature: `${sig}00` },
      { signature: sig.slice(0, -2) },
      { signature: `${sig}, ${sig}` },
      { signature: `sha256=${'g'.repeat(64)}` },
      { signature: '' },
      { timestamp: 'abc' },
      { timestamp: '-5' },
      { timestamp: '1.5' },
      { timestamp: '1e3' },
      { timestamp: ' 1790000000' },
      { timestamp: '' },
      { timestamp: '99999999999999999999' },
      { timestamp: undefined },
      { signature: undefined },
    ];
    for (const c of cases) expect({ c, e: await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', { ...good, ...c })) }).toMatchObject({ e: GENERIC });
  });

  test('a body that was sent but not captured fails closed', async () => {
    const f = setup({ requireSignature: true });
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req({ body: null })))).toMatchObject(GENERIC);
  });

  test('an empty body (GET) signs the empty string', async () => {
    const f = setup({ requireSignature: true });
    const t = String(Math.floor(T0 / 1000));
    const r: SignedRequest = { method: 'GET', target: '/v1/x', body: Buffer.alloc(0), timestamp: t, signature: signRequest(SECRET, t, 'GET', '/v1/x', Buffer.alloc(0)) };
    await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', r)).resolves.toMatchObject({ id: f.row.id });
  });

  test('a replay of a valid signature inside the window is refused; a fresh timestamp is fine', async () => {
    const f = setup({ requireSignature: true });
    const r = f.req();
    await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', r)).resolves.toBeDefined();
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', r))).toMatchObject(GENERIC);
    expect(f.failures.some((x) => x.reason === 'signature_replayed')).toBe(true);
    f.clock.now += 1000;
    await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req())).resolves.toBeDefined();
  });

  test('a replay is refused by another instance (and after a restart): the record is in the database, not in memory', async () => {
    const f = setup({ requireSignature: true });
    const r = f.req();
    await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', r)).resolves.toBeDefined();
    expect(await fail(f.instance().authenticate(f.key.key, 'r', '2.2.2.2', r))).toMatchObject(GENERIC);
    expect(f.failures.some((x) => x.reason === 'signature_replayed')).toBe(true);
  });

  test('an upper-case hex copy of a used signature is the same signature (replayed)', async () => {
    const f = setup({ requireSignature: true });
    const r = f.req();
    await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', r)).resolves.toBeDefined();
    const upper = `sha256=${(r.signature as string).slice(7).toUpperCase()}`;
    expect(await fail(f.instance().authenticate(f.key.key, 'r', '1.1.1.1', { ...r, signature: upper }))).toMatchObject(GENERIC);
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', { ...r, signature: upper }))).toMatchObject(GENERIC);
    expect(f.failures.filter((x) => x.reason === 'signature_replayed').length).toBeGreaterThan(0);
  });

  test('concurrent replays of one signature: exactly one wins', async () => {
    const f = setup({ requireSignature: true });
    const r = f.req();
    const results = await Promise.all(Array.from({ length: 5 }, () => fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', r))));
    expect(results.filter((x) => x === null)).toHaveLength(1);
  });

  test('a bad signature charges the per-address failure budget, and an exhausted address is throttled before the secret is opened', async () => {
    const f = setup({ requireSignature: true }, { ipFailureBurst: 3 });
    const bad = f.req({ signature: `sha256=${'1'.repeat(64)}` });
    for (let i = 0; i < 3; i++) expect(await fail(f.svc.authenticate(f.key.key, 'r', '9.9.9.9', bad))).toMatchObject(GENERIC);
    const opened = f.opened;
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '9.9.9.9', bad))).toMatchObject({ code: 'rate_limited' });
    expect(f.opened).toBe(opened);
    // another address is unaffected
    await expect(f.svc.authenticate(f.key.key, 'r', '8.8.8.8', f.req())).resolves.toBeDefined();
  });

  test.each([undefined, '', 'unknown', 'not-an-ip'])('signature failures with no usable address (%j) charge no shared bucket and never hit the pre-secret 429', async (addr) => {
    const f = setup({ requireSignature: true }, { ipFailureBurst: 3 });
    const bad = f.req({ signature: `sha256=${'1'.repeat(64)}` });
    for (let i = 0; i < 6; i++) expect(await fail(f.svc.authenticate(f.key.key, 'r', addr, bad))).toMatchObject(GENERIC);
    expect(f.opened).toBe(6);
    // nothing leaked into any address's budget: a real address and a valid signed request still pass
    await expect(f.svc.authenticate(f.key.key, 'r', addr, f.req())).resolves.toBeDefined();
    f.clock.now += 1000; // a new timestamp, so the second valid signature is not a replay
    await expect(f.svc.authenticate(f.key.key, 'r', '7.7.7.7', f.req())).resolves.toBeDefined();
  });

  test('a validly signed request from an address whose budget is spent is throttled (429) before the secret is opened', async () => {
    const f = setup({ requireSignature: true }, { ipFailureBurst: 2 });
    const bad = f.req({ signature: `sha256=${'1'.repeat(64)}` });
    for (let i = 0; i < 2; i++) await fail(f.svc.authenticate(f.key.key, 'r', '6.6.6.6', bad));
    const opened = f.opened;
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '6.6.6.6', f.req()))).toMatchObject({ code: 'rate_limited' });
    expect(f.opened).toBe(opened);
  });

  test('the signature check never reveals a suspended workspace to a caller without the signing secret', async () => {
    const f = setup({ requireSignature: true, workspaceStatus: 'suspended' });
    expect(await fail(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req({ signature: `sha256=${'2'.repeat(64)}` })))).toMatchObject(GENERIC);
    await expect(f.svc.authenticate(f.key.key, 'r', '1.1.1.1', f.req())).rejects.toMatchObject({ code: 'workspace_suspended' });
  });

  test('a wrong key is refused before any signature work', async () => {
    const f = setup({ requireSignature: true });
    const other = generateApiKey('test');
    expect(await fail(f.svc.authenticate(`wb_test_${f.key.prefix}_${other.secret}`, 'r', '1.1.1.1', f.req()))).toMatchObject(GENERIC);
    expect(f.opened).toBe(0);
  });
});
