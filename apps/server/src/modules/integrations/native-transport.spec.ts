import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type Transaction } from 'kysely';
import type { ExecuteResult } from '@wb/types';
import type { DB } from '../../db/schema.generated';
import type { HttpRequest, HttpResult } from '../../common/http/transport';
import type { TenantContext } from '../../common/request-context';
import { makeScrubber } from './ledger-scrub';
import { makePrepared } from './call-phases';
import { type AuthorizedBlob, authorizeRowFile } from './authorized-blob';
import type { RowFileReader } from './row-file-cells';
import { IntegrationsService } from './integrations.service';
import type { LedgerRow } from './ledger.service';
import type { GuardedTransport, NativeOperation, NativePack, NativeRequest, NativeResult, NativeRun, NativeTransportIo } from './native-operation.port';

const WS = '11111111-1111-4111-8111-111111111111';
const CID = '22222222-2222-4222-8222-222222222222';
const ctx: TenantContext = { workspaceId: WS, requestId: 'req-1', actor: { kind: 'user', userId: '44444444-4444-4444-8444-444444444444', roles: [], attributes: {} } };
const SECRET = 'sk_live_secret_value';
const API_VERSION = '2026-01-01';
const PACK_BASE = 'https://api.pack.test/pg';

const ok200: HttpResult = { status: 200, headers: {}, text: '{}', url: '' };

interface Row { id: string; key: string; name: string; description: null; base_url: string; auth_type: string; auth_config: Record<string, unknown>; default_headers: Record<string, string>; timeout_ms: number; has_secret: boolean }
interface Over { secret?: string; reply?: (req: HttpRequest) => HttpResult; provider?: string; packBase?: string; baseUrl?: string; authType?: string; authConfig?: Record<string, unknown>; defaultHeaders?: Record<string, string>; storage?: { readObject: (bucket: string, path: string, maxBytes: number) => Promise<{ bytes: Buffer; mime: string } | null> } }

function build(over: Over = {}) {
  const sent: HttpRequest[] = [];
  const timeouts: number[] = [];
  const cur = { secret: over.secret ?? SECRET };
  const row: Row = {
    id: CID, key: 'pg', name: 'PG', description: null, base_url: over.baseUrl ?? 'https://connector-row.evil.test/v9', auth_type: over.authType ?? 'bearer',
    auth_config: over.authConfig ?? {}, default_headers: over.defaultHeaders ?? {}, timeout_ms: 5000, has_secret: true,
  };
  const pack: NativePack = { provider: over.provider ?? 'razorpay', environment: 'test', baseUrl: over.packBase ?? PACK_BASE };
  const svc = new IntegrationsService(
    { withTenant: (_c: unknown, fn: (t: unknown) => unknown) => fn({}) } as never,
    {} as never,
    { findConnector: async () => row, isPackConnector: async () => true } as never,
    { value: async () => cur.secret } as never,
    {} as never,
    { INTEGRATIONS_ALLOW_PRIVATE: false, CASHFREE_API_VERSION: API_VERSION } as never,
    { canRead: async () => true },
    { take: async () => undefined } as never,
    (async (req: HttpRequest, g?: { timeoutMs?: number }) => (sent.push(req), timeouts.push(g?.timeoutMs ?? -1), over.reply ? over.reply(req) : ok200)) as never,
    undefined,
    { isBound: () => true, packOf: async () => pack, resolve: () => null },
    over.storage as never,
  );
  const via = <T>(run: (http: GuardedTransport) => Promise<T>, signal?: AbortSignal, record?: NativeTransportIo['record']) => svc.withPackTransport(ctx, CID, (http) => run(http), { authorize: async () => undefined, signal, record });
  return { svc, sent, timeouts, via, setSecret: (v: string) => { cur.secret = v; } };
}

const get = (path: string, extra: Partial<NativeRequest> = {}): NativeRequest => ({ method: 'GET', path, ...extra });
const lower = (h: Record<string, string>): string[] => Object.keys(h).map((k) => k.toLowerCase());

// Known gap: the abort tests below drive a fake guarded transport; the real #nativeTransport's own abort bookkeeping
// (inflight/record around the guarded fetch) is not exercised here.
describe('[integrations] native transport: assertNativePath', () => {
  test.each([
    ['a double slash', '/orders//x'],
    ['a dot-dot segment', '/orders/..'],
    ['an encoded dot-dot segment', '/%2e%2e/admin'],
    ['an upper-case encoded dot-dot segment', '/orders/%2E%2E/x'],
    ['an encoded slash inside a segment', '/orders/a%2fb'],
    ['an upper-case encoded slash inside a segment', '/orders/a%2Fb'],
    ['an encoded backslash inside a segment', '/orders/a%5cb'],
    ['a literal dot segment', '/orders/./x'],
    ['a query character', '/orders?x=1'],
    ['a fragment character', '/orders#frag'],
    ['no leading slash', 'orders/1'],
    ['an absolute URL', 'https://evil.test/x'],
    ['a malformed escape', '/orders/%zz'],
    ['an empty path', ''],
    ['a lone encoded dot segment', '/%2e'],
    ['a leading dot-dot segment', '/../x'],
    ['a literal backslash', '/orders\\x'],
    ['a literal non-ASCII character', '/orders/caf\u00e9'],
  ])('rejects %s and sends nothing', async (_name, path) => {
    const f = build();
    await expect(f.via((http) => http.send(get(path)))).rejects.toThrow('The request path is invalid');
    expect(f.sent).toHaveLength(0);
  });

  test('a pack base with a trailing slash joins without doubling the slash', async () => {
    const f = build({ packBase: `${PACK_BASE}/` });
    await f.via((http) => http.send(get('/orders')));
    expect(f.sent[0].url).toBe(`${PACK_BASE}/orders`);
  });

  test('accepts a normal path and joins it onto the pack base', async () => {
    const f = build();
    await f.via((http) => http.send(get('/orders/order_1%20x/links', { query: { a: 'b c' } })));
    expect(f.sent[0].url).toBe(`${PACK_BASE}/orders/order_1%20x/links?a=b+c`);
    expect(f.sent[0].method).toBe('GET');
  });
});

describe('[integrations] native transport: headers and origin', () => {
  test.each(['authorization', 'Authorization', 'proxy-authorization', 'cookie', 'Cookie', 'x-api-key', 'X-API-KEY', 'host', 'Host', 'content-length'])('refuses the forbidden header %s', async (h) => {
    const f = build();
    await expect(f.via((http) => http.send(get('/x', { headers: { [h]: 'v' } })))).rejects.toThrow(/may not be set by an operation/);
    expect(f.sent).toHaveLength(0);
  });

  test('refuses the connector auth header name (any casing) and its default header names', async () => {
    const f = build({ authType: 'api_key_header', authConfig: { header: 'X-Pay-Secret' }, defaultHeaders: { 'X-Tenant-Id': 't1' } });
    await expect(f.via((http) => http.send(get('/x', { headers: { 'x-pay-secret': 'v' } })))).rejects.toThrow(/may not be set/);
    await expect(f.via((http) => http.send(get('/x', { headers: { 'X-TENANT-ID': 'v' } })))).rejects.toThrow(/may not be set/);
    expect(f.sent).toHaveLength(0);
    await f.via((http) => http.send(get('/x', { headers: { 'X-Idempotency-Key': 'k1' } })));
    expect(f.sent[0].headers).toMatchObject({ 'X-Pay-Secret': SECRET, 'X-Tenant-Id': 't1', 'X-Idempotency-Key': 'k1' });
  });

  test('refuses a header value or name containing a line break', async () => {
    const f = build();
    await expect(f.via((http) => http.send(get('/x', { headers: { 'X-Note': 'a\r\nX-Evil: 1' } })))).rejects.toThrow('Header values may not contain line breaks');
    await expect(f.via((http) => http.send(get('/x', { headers: { 'X-Note': 'a\nb' } })))).rejects.toThrow('Header values may not contain line breaks');
    await expect(f.via((http) => http.send(get('/x', { headers: { 'X-No\rte': 'a' } })))).rejects.toThrow('Header values may not contain line breaks');
    expect(f.sent).toHaveLength(0);
  });

  test('Cashfree: the pinned x-api-version replaces any casing of itself from the base headers; an operation may not set it', async () => {
    const f = build({ provider: 'cashfree', defaultHeaders: { 'X-API-Version': 'stale', 'x-api-VERSION': 'stale2' } });
    await f.via((http) => http.send(get('/orders')));
    const h = f.sent[0].headers;
    expect(lower(h).filter((k) => k === 'x-api-version')).toHaveLength(1);
    expect(h['x-api-version']).toBe(API_VERSION);
    await expect(f.via((http) => http.send(get('/orders', { headers: { 'X-Api-Version': 'x' } })))).rejects.toThrow(/may not be set/);
    expect(f.sent).toHaveLength(1);
  });

  test('Cashfree with no default headers: an operation still may not set x-api-version (the pin itself forbids it)', async () => {
    const f = build({ provider: 'cashfree', defaultHeaders: {} });
    await expect(f.via((http) => http.send(get('/orders', { headers: { 'x-api-version': 'x' } })))).rejects.toThrow(/may not be set/);
    expect(f.sent).toHaveLength(0);
  });

  test('a non-Cashfree pack does not pin x-api-version', async () => {
    const f = build({ provider: 'razorpay' });
    await f.via((http) => http.send(get('/orders', { headers: { 'x-api-version': 'mine' } })));
    expect(f.sent[0].headers['x-api-version']).toBe('mine');
  });

  test('the base URL is the pack\'s, never the connector row\'s, and every request stays on the pinned origin', async () => {
    const f = build({ baseUrl: 'https://connector-row.evil.test/v9' });
    await f.via(async (http) => {
      await http.send(get('/orders'));
      // characters that could re-point a naive concatenation are percent-data inside the path, never an authority
      await http.send(get('/@evil.test/x'));
      await http.send(get('/orders/a:b', { query: { next: 'https://evil.test/' } }));
    });
    for (const r of f.sent) expect(new URL(r.url).origin).toBe('https://api.pack.test');
    expect(f.sent[0].url).toBe(`${PACK_BASE}/orders`);
    expect(f.sent[1].url).toBe(`${PACK_BASE}/@evil.test/x`);
  });

  test('a JSON body sets Content-Type and a GET never carries a body', async () => {
    const f = build();
    await f.via(async (http) => {
      await http.send({ method: 'POST', path: '/x', body: { a: 1 } });
      await http.send(get('/x', { body: { a: 1 } }));
    });
    expect(f.sent[0].body).toBe('{"a":1}');
    expect(f.sent[0].headers['Content-Type']).toBe('application/json');
    expect(f.sent[1].body).toBeNull();
  });
});

// ---- performCall: the abort contract of a native perform ------------------------------------------------------------------

const never = (): Promise<never> => new Promise(() => undefined);
const dummyTx = new Kysely<DB>({
  dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() },
}) as unknown as Transaction<DB>;

function nativeFixture(perform: NativeOperation['perform']) {
  const logged: LedgerRow[] = [];
  const svc = new IntegrationsService(
    {} as never, {} as never, {} as never, {} as never,
    { log: async (_c: TenantContext, row: LedgerRow) => (logged.push(row), `id-${logged.length}`) } as never,
    {} as never, { canRead: async () => true }, { take: async () => undefined } as never, (async () => ok200) as never,
  );
  const ios: NativeTransportIo[] = [];
  const sends: NativeRequest[] = [];
  const answers: Array<Promise<HttpResult>> = [];
  // a fake guarded transport with the real one's bookkeeping: inflight while unanswered, record when answered, abort stops the next send
  const transport = (io: NativeTransportIo): GuardedTransport => {
    ios.push(io);
    return {
      send: async (req) => {
        sends.push(req);
        if (io.signal?.aborted) throw new Error('aborted before send');
        const flight = { method: req.method, path: req.path, started: Date.now() };
        io.inflight.add(flight);
        const answer = answers.shift() ?? never();
        const res = await answer;
        io.inflight.delete(flight);
        io.record({ method: req.method, path: req.path, status: res.status, error: null, durationMs: 1 });
        return res;
      },
    };
  };
  const op: NativeOperation = {
    provider: 'razorpay', key: 'k', readOnly: false, perform,
    prepare: async () => ({ state: null }),
    finish: async (_tx, _c, _s, result: NativeResult): Promise<ExecuteResult> => ({ call_id: '', ok: result.kind === 'response', status: null, output: null, error: result.kind === 'error' ? result.error : null }),
  };
  const run: NativeRun = { op, state: null, skip: undefined, ctx: {} as never, input: {}, transport };
  const prepared = makePrepared(
    {
      callId: 'call-1', operationId: 'o1', connectorKey: 'pg', operationKey: 'k', context: 'post_action', inputs: null, actorId: null, idempotent: false, idempotencyKey: null,
      requestHash: 'h', timeoutMs: 5000, attempt: 1, probe: false, test: false, renderError: null,
    },
    { request: null, needles: [], scrub: makeScrubber(SECRET, {}), resolved: {} as never, native: run },
  );
  return { svc, prepared, ios, sends, answers, logged };
}

describe('[integrations] native perform abort (performCall)', () => {
  test('an abort before the first send gives sent:false, aborted:true and nothing is sent', async () => {
    const f = nativeFixture(async (_s, http) => ({ kind: 'response', result: await http.send({ method: 'GET', path: '/a' }) }));
    const ac = new AbortController();
    ac.abort();
    const out = await f.svc.performCall(f.prepared, { signal: ac.signal });
    expect(out).toMatchObject({ kind: 'error', sent: false, aborted: true });
    expect(f.sends).toHaveLength(0);
  });

  test('an abort after perform starts but before any send gives sent:false', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const f = nativeFixture(async (_s, http) => {
      await gate;
      return { kind: 'response', result: await http.send({ method: 'GET', path: '/a' }) };
    });
    const ac = new AbortController();
    const pending = f.svc.performCall(f.prepared, { signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    ac.abort();
    release();
    const out = await pending;
    expect(out).toMatchObject({ kind: 'error', sent: false, aborted: true });
    expect(f.sends).toHaveLength(0);
  });

  test('an abort after one send gives sent:true, aborted:true, and the in-flight exchange is ledgered as unanswered', async () => {
    const f = nativeFixture(async (_s, http) => {
      await http.send({ method: 'POST', path: '/first' }); // answered
      const second = http.send({ method: 'POST', path: '/second' }); // in flight when the abort fires
      const third = http.send({ method: 'POST', path: '/third' }); // in flight too
      return { kind: 'response', result: (await Promise.all([second, third]))[0] };
    });
    f.answers.push(Promise.resolve(ok200));
    const ac = new AbortController();
    const pending = f.svc.performCall(f.prepared, { signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    expect(f.ios[0].inflight.size).toBe(2);
    ac.abort();
    const out = await pending;
    expect(out).toMatchObject({ kind: 'error', sent: true, aborted: true });
    expect(f.sends.map((s) => s.path)).toEqual(['/first', '/second', '/third']);
    // the unanswered exchanges moved from `inflight` into the exchange list that finish ledgers
    expect(f.ios[0].inflight.size).toBe(0);
    await f.svc.finishCall(dummyTx, ctx, f.prepared, out);
    const extra = f.logged.slice(0, -1);
    expect(extra.map((r) => [r.status_code, r.ok])).toEqual([[200, true], [null, false]]);
    expect(extra[1].error).toBe('The call was aborted before an answer');
  });

  test('a send after the abort is refused without starting an exchange', async () => {
    let later: Promise<unknown> = Promise.resolve();
    const ac = new AbortController();
    const f = nativeFixture(async (_s, http) => {
      await http.send({ method: 'GET', path: '/first' });
      ac.abort();
      later = http.send({ method: 'GET', path: '/second' }).catch((e: Error) => e.message);
      return { kind: 'error', error: 'unreachable', sent: true };
    });
    f.answers.push(Promise.resolve(ok200));
    const out = await f.svc.performCall(f.prepared, { signal: ac.signal });
    expect(out).toMatchObject({ kind: 'error', sent: true, aborted: true });
    expect(await later).toBe('The call was aborted before it was sent');
    expect(f.sends.map((s) => s.path)).toEqual(['/first']);
  });
});

describe('[integrations] native transport: multipart files from storage', () => {
  const OBJ = '33333333-3333-4333-8333-333333333333/55555555-5555-4555-8555-555555555555/01a1392f-fea9-7bc7-85f9-46158bc40682-odo.jpg';
  const PATH = `${WS}/${OBJ}`;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 13, 10]);
  const ROW = { tableId: '33333333-3333-4333-8333-333333333333', rowId: '55555555-5555-4555-8555-555555555555' };
  // a stand-in transaction whose upload-record lookup always finds the record, so `authorizeRowFile` mints (its own checks are in authorized-blob.spec.ts)
  const chain = { where: () => chain, executeTakeFirst: async () => ({ column_id: 'c' }) };
  const recordTx = { selectFrom: () => ({ select: () => chain }) };
  const holds = (path: string): RowFileReader => ({ heldCell: async () => ({ value: [{ path }] }) });
  const mint = (ws: string, path: string): Promise<AuthorizedBlob> => authorizeRowFile(recordTx as never, holds(path), {} as never, ws, ROW, path);
  let BLOB: AuthorizedBlob;
  beforeAll(async () => {
    BLOB = await mint(WS, PATH);
  });
  const file = (blob?: AuthorizedBlob, over: Record<string, unknown> = {}) => ({ field: 'image', filename: 'odo.jpg', blob: blob ?? BLOB, mimes: ['image/png', 'image/jpeg'], maxBytes: 1024, ...over });
  const post = (files: ReturnType<typeof file>[], extra: Partial<NativeRequest> = {}): NativeRequest => ({ method: 'POST', path: '/extract', multipart: { fields: { lastKnownKm: '42' }, files }, ...extra });
  const storage = (got: { bytes: Buffer; mime: string } | null | Error) => {
    const readObject = jest.fn(async () => {
      if (got instanceof Error) throw got;
      return got;
    });
    return { readObject };
  };

  test('sends the stored bytes unchanged as multipart, with the transport-set Content-Type and no JSON body', async () => {
    const st = storage({ bytes: PNG, mime: 'image/png' });
    const f = build({ storage: st });
    await f.via((http) => http.send(post([file()])));
    expect(st.readObject).toHaveBeenCalledWith('table-files', PATH, 1024, { signal: expect.any(AbortSignal) });
    const req = f.sent[0]!;
    const ct = req.headers['Content-Type']!;
    expect(ct).toMatch(/^multipart\/form-data; boundary=----wb[0-9a-f]{32}$/);
    const body = req.body as Buffer;
    expect(Buffer.isBuffer(body)).toBe(true);
    expect(body.includes(PNG)).toBe(true);
    expect(body.toString('latin1')).toContain('name="lastKnownKm"\r\n\r\n42');
    expect(body.toString('latin1')).toContain('name="image"; filename="odo.jpg"\r\nContent-Type: image/png');
  });

  test('refuses a blob of another workspace and reads nothing', async () => {
    const other = await mint('99999999-9999-4999-8999-999999999999', `99999999-9999-4999-8999-999999999999/${OBJ}`);
    const st = storage({ bytes: PNG, mime: 'image/png' });
    const f = build({ storage: st });
    await expect(f.via((http) => http.send(post([file(other)])))).rejects.toThrow('The files could not be read');
    expect(st.readObject).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(0);
  });

  test.each([
    ['a plain object with a valid path', { bucket: 'table-files', path: PATH }],
    ['a copy of a minted blob', { ...({ bucket: 'table-files', path: PATH } as object) }],
    ['a traversal', { bucket: 'table-files', path: `${WS}/../../etc/passwd` }],
  ])('refuses %s (not minted by authorizeRowFile) and reads nothing', async (_n, blob) => {
    const st = storage({ bytes: PNG, mime: 'image/png' });
    const f = build({ storage: st });
    await expect(f.via((http) => http.send(post([file(blob as never)])))).rejects.toThrow('The files could not be read');
    expect(st.readObject).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(0);
  });

  test('a bad field name or filename, or an invalid request path, is refused before any file is read', async () => {
    const st = storage({ bytes: PNG, mime: 'image/png' });
    const f = build({ storage: st });
    await expect(f.via((http) => http.send(post([file(undefined, { filename: 'a.jpg\r\nX: y' })])))).rejects.toThrow('The files could not be read');
    await expect(f.via((http) => http.send(post([file(undefined, { field: 'a"b' })])))).rejects.toThrow('The files could not be read');
    // the origin check after the path build is a backstop no validated path can reach; an authority trick dies in the path check, before any read
    for (const path of ['//evil.test/x', '/a/../b', '/a%2fb', '/x?y=1']) await expect(f.via((http) => http.send({ ...post([file()]), path }))).rejects.toThrow('The request path is invalid');
    expect(st.readObject).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(0);
  });

  test('the total over all files is capped at 32 MB: the second read gets only what is left', async () => {
    const { ObjectTooLargeError } = await import('../../common/storage/storage-common');
    const big = Buffer.alloc(16 * 1024 * 1024);
    // like the real store: an object larger than the bound it is asked for is refused
    const readObject = jest.fn(async (_b: string, _p: string, max: number) => {
      if (big.length > max) throw new ObjectTooLargeError(max);
      return { bytes: big, mime: 'image/png' };
    });
    const f = build({ storage: { readObject } });
    const one = () => file(undefined, { maxBytes: 2 ** 40 });
    await f.via((http) => http.send(post([one(), one()])));
    expect(readObject.mock.calls.map((c) => c[2])).toEqual([16 * 1024 * 1024, 16 * 1024 * 1024]);
    readObject.mockClear();
    await expect(f.via((http) => http.send(post([one(), one(), one()])))).rejects.toThrow('The file is too large');
    expect(readObject.mock.calls.map((c) => c[2])).toEqual([16 * 1024 * 1024, 16 * 1024 * 1024, 0]);
  });

  test('a call aborted while the first file is being read stops before the second read and sends nothing', async () => {
    const ac = new AbortController();
    const readObject = jest.fn(async () => {
      ac.abort();
      return { bytes: PNG, mime: 'image/png' };
    });
    const f = build({ storage: { readObject } });
    await expect(f.via((http) => http.send(post([file(), file()])), ac.signal)).rejects.toThrow('The call was aborted before it was sent');
    expect(readObject).toHaveBeenCalledTimes(1);
    expect(f.sent).toHaveLength(0);
  });

  test('a read that never settles fails the call at the read timeout and frees its permit (3 stalled reads do not block the next call)', async () => {
    const stalled = { readObject: jest.fn(() => new Promise<never>(() => undefined)) };
    const f = build({ storage: stalled });
    (f.svc as unknown as { readTimeoutMs: number }).readTimeoutMs = 30;
    const stuck = [1, 2, 3, 4].map(() => f.via((http) => http.send(post([file()]))).catch((e: Error) => e.message));
    expect(await Promise.all(stuck)).toEqual(Array(4).fill('The files could not be read'));
    // the fourth only got a permit once an earlier one timed out, and the service is usable again afterwards
    stalled.readObject.mockImplementation(async () => ({ bytes: PNG, mime: 'image/png' }) as never);
    await expect(f.via((http) => http.send(post([file()])))).resolves.toBeDefined();
  });

  test('an abort during a read ends the call at once, even if the backend ignores the signal', async () => {
    const ac = new AbortController();
    const f = build({ storage: { readObject: jest.fn(() => new Promise<never>(() => undefined)) } });
    const p = f.via((http) => http.send(post([file()])), ac.signal);
    await new Promise((r) => setImmediate(r));
    ac.abort();
    await expect(p).rejects.toThrow('The call was aborted before it was sent');
    expect(f.sent).toHaveLength(0);
  });

  test('a call aborted while it waits for a permit leaves the queue and reads nothing', async () => {
    const stalled = { readObject: jest.fn(() => new Promise<never>(() => undefined)) };
    const f = build({ storage: stalled });
    (f.svc as unknown as { readTimeoutMs: number }).readTimeoutMs = 60_000;
    const holders = [1, 2, 3].map(() => f.via((http) => http.send(post([file()]))).catch(() => undefined));
    await new Promise((r) => setImmediate(r));
    expect(stalled.readObject).toHaveBeenCalledTimes(3);
    const ac = new AbortController();
    const waiting = f.via((http) => http.send(post([file()])), ac.signal);
    await new Promise((r) => setImmediate(r));
    ac.abort();
    await expect(waiting).rejects.toThrow('The call was aborted before it was sent');
    expect(stalled.readObject).toHaveBeenCalledTimes(3);
    void holders;
  });

  test('a MIME type outside the allow-list, a missing object and a storage error are refused with generic messages', async () => {
    for (const [got, msg] of [
      [{ bytes: PNG, mime: 'text/html' }, 'The file type is not accepted'],
      [null, 'The files could not be read'],
      [new Error(`secret detail ${PATH}`), 'The files could not be read'],
    ] as const) {
      const f = build({ storage: storage(got) });
      const err = (await f.via((http) => http.send(post([file()]))).catch((e: unknown) => e)) as Error;
      expect(err.message).toBe(msg);
      expect(f.sent).toHaveLength(0);
    }
  });

  test('an object over the cap is refused', async () => {
    const { ObjectTooLargeError } = await import('../../common/storage/storage-common');
    const f = build({ storage: storage(new ObjectTooLargeError(1024)) });
    await expect(f.via((http) => http.send(post([file()])))).rejects.toThrow('The file is too large');
  });

  test('an operation cannot set Content-Type, combine a body with files, or send files without storage or files', async () => {
    const st = storage({ bytes: PNG, mime: 'image/png' });
    const f = build({ storage: st });
    await expect(f.via((http) => http.send(post([file()], { headers: { 'content-type': 'text/plain' } })))).rejects.toThrow(/may not be set/);
    await expect(f.via((http) => http.send(post([file()], { body: { a: 1 } })))).rejects.toThrow(/not both/);
    await expect(f.via((http) => http.send(post([])))).rejects.toThrow(/needs a file/);
    await expect(build().via((http) => http.send(post([file()])))).rejects.toThrow('The files could not be read');
    expect(f.sent).toHaveLength(0);
  });

  test('the platform bounds the number of files and the bytes read, whatever the operation asks for', async () => {
    const st = storage({ bytes: PNG, mime: 'image/png' });
    const f = build({ storage: st });
    await expect(f.via((http) => http.send(post(Array.from({ length: 5 }, () => file()))))).rejects.toThrow('Too many files');
    await f.via((http) => http.send(post([file(undefined, { maxBytes: 2 ** 40 })])));
    expect(st.readObject).toHaveBeenCalledWith('table-files', PATH, 16 * 1024 * 1024, { signal: expect.any(AbortSignal) });
  });
});

// CE-I3 T4c: a pack of an OAuth2 client-credentials vendor (Uber Fleet): the token comes from the PINNED base, never from the connector row
describe('[integrations] native transport: client-credentials pack', () => {
  const TOKEN = 'ubt_abc123';
  const json = (status: number, body: unknown): HttpResult => ({ status, headers: { 'content-type': 'application/json' }, text: JSON.stringify(body), url: '' });
  const oauthPack = (over: Over = {}) =>
    build({
      provider: 'uber', authType: 'oauth2_client_credentials', authConfig: { clientId: 'cid', tokenUrl: 'https://connector-row.evil.test/token' }, packBase: PACK_BASE,
      reply: (req) => (req.url.endsWith('/oauth/token') ? json(200, { access_token: TOKEN, expires_in: 3600 }) : ok200),
      ...over,
    });

  test('fetches the token from <pack base>/oauth/token (not the row tokenUrl) and sends it as a Bearer', async () => {
    const f = oauthPack();
    await f.via((http) => http.send(get('/fleet/search')));
    expect(f.sent.map((r) => r.url)).toEqual([`${PACK_BASE}/oauth/token`, `${PACK_BASE}/fleet/search`]);
    expect(f.sent[0].body).toContain('client_id=cid');
    expect(f.sent[1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  test('a rejected token (401) is dropped: the next call fetches a new one', async () => {
    let n = 0;
    const f = oauthPack({ reply: (req) => (req.url.endsWith('/oauth/token') ? json(200, { access_token: `ubt_${++n}`, expires_in: 3600 }) : json(401, {})) });
    await f.via((http) => http.send(get('/fleet/search')));
    await f.via((http) => http.send(get('/fleet/search')));
    expect(f.sent.filter((r) => r.url.endsWith('/oauth/token'))).toHaveLength(2);
  });

  test('a failed token exchange sends nothing to the data endpoint and never echoes the vendor text', async () => {
    const f = oauthPack({ reply: () => json(500, { detail: 'vendor-secret-text' }) });
    const err = await f.via((http) => http.send(get('/fleet/search'))).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain('vendor-secret-text');
    expect(f.sent.map((r) => r.url)).toEqual([`${PACK_BASE}/oauth/token`]);
  });

  test('the token and the client secret never reach a recorded exchange or a thrown error, even when the data endpoint echoes them', async () => {
    const f = oauthPack({ reply: (req) => { if (req.url.endsWith('/oauth/token')) return json(200, { access_token: TOKEN, expires_in: 3600 }); throw new Error(`upstream said ${TOKEN} and ${SECRET}`); } });
    const seen: unknown[] = [];
    const err = await f.via((http) => http.send(get(`/fleet/search`)), undefined, (e) => seen.push(e)).catch((e: Error) => e);
    expect(seen).toHaveLength(1);
    for (const out of [JSON.stringify(seen), String((err as Error).message)]) {
      expect(out).not.toContain(TOKEN);
      expect(out).not.toContain(SECRET);
    }
  });

  test('one token serves two calls; a changed client secret fetches a new one; concurrent first calls share one fetch', async () => {
    const f = oauthPack();
    await f.via((http) => http.send(get('/fleet/search')));
    await f.via((http) => http.send(get('/fleet/search')));
    expect(f.sent.filter((r) => r.url.endsWith('/oauth/token'))).toHaveLength(1);
    const g = oauthPack();
    await Promise.all([g.via((http) => http.send(get('/fleet/search'))), g.via((http) => http.send(get('/fleet/search')))]);
    expect(g.sent.filter((r) => r.url.endsWith('/oauth/token'))).toHaveLength(1);
    f.setSecret('rotated-secret-2');
    await f.via((http) => http.send(get('/fleet/search')));
    expect(f.sent.filter((r) => r.url.endsWith('/oauth/token'))).toHaveLength(2);
  });

  test('the token fetch and the data request share one timeout budget', async () => {
    const f = oauthPack({ reply: (req) => { if (req.url.endsWith('/oauth/token')) { const end = Date.now() + 60; while (Date.now() < end); return json(200, { access_token: TOKEN, expires_in: 3600 }); } return ok200; } });
    await f.via((http) => http.send(get('/fleet/search')));
    expect(f.timeouts).toHaveLength(2);
    expect(f.timeouts[1]).toBeLessThan(f.timeouts[0]);
  });

  test('an operation still cannot set its own Authorization header', async () => {
    const f = oauthPack();
    await expect(f.via((http) => http.send(get('/fleet/search', { headers: { Authorization: 'Bearer x' } })))).rejects.toThrow('may not be set');
  });
});
