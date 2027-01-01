import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConnectionRuntime } from '../registry/connector';
import { secretNeedles } from '../../../common/http/scrub';
import { InflowFetchError } from './errors';
import { InflowHttp, type InflowLimitValues } from './http';

// Track E Task 8: the HTTP wrapper connectors fetch through (INFLOW_LIMITS, classification, scrubbing, connection auth).
describe('[inflow] http wrapper', () => {
  let server: Server;
  let base: string;
  let seen: { url: string; headers: IncomingMessage['headers']; body: string }[];
  const timers = new Set<NodeJS.Timeout>();
  const KEY = 'sk-live-abcdef123456';
  // Reserved characters, so the encodeURIComponent and URLSearchParams forms each differ from the plain secret and from each other.
  const RESERVED = 'p@ss word/+&';

  const limits: InflowLimitValues = { responseBytes: 5 * 1024 * 1024, timeoutMs: 10_000, csvChunkRows: 5000, maxPages: 10_000 };
  // The shared client has a 10 s deadline, 20x the old 500 ms, that never matters on a loaded runner. The timeout tests below use /slow, which never answers, so only a deadline can end the request: no race against a response.
  const open = new InflowHttp({ INTEGRATIONS_ALLOW_PRIVATE: true }, limits);

  const conn = (config: Record<string, unknown> = {}, secret: string | null = KEY): ConnectionRuntime => ({
    id: 'c1',
    workspaceId: 'w1',
    connectorKey: 'rest',
    config,
    getSecret: async () => secret,
    getAccessToken: async () => null,
  });
  const get = (path: string, c = conn({ baseUrl: base, auth: 'none' }), extra: Record<string, unknown> = {}) =>
    open.request(c, { url: `${base}${path}`, method: 'GET', ...extra });
  const fail = async (p: Promise<unknown>): Promise<InflowFetchError> => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(InflowFetchError);
    return e as InflowFetchError;
  };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        const path = (req.url ?? '').split('?')[0];
        const echoed = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '');
        switch (path) {
          case '/ok':
            return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ a: 1, url: req.url }));
          case '/empty':
            return void res.writeHead(204).end();
          case '/text':
            return void res.writeHead(200, { 'content-type': 'text/plain' }).end('not json');
          case '/429':
            return void res.writeHead(429, { 'retry-after': '7' }).end('slow down');
          case '/429-nohdr':
            return void res.writeHead(429).end('slow down');
          case '/500':
          case '/502':
          case '/503':
            return void res.writeHead(Number(path.slice(1))).end('upstream broke');
          case '/408':
            return void res.writeHead(408).end('request timeout');
          case '/400':
          case '/404':
            return void res.writeHead(Number(path.slice(1))).end('nope');
          case '/401':
            return void res.writeHead(401).end(`invalid credentials: ${echoed}`);
          case '/big': {
            res.writeHead(200, { 'content-type': 'application/json' });
            return void res.end(Buffer.alloc(6 * 1024 * 1024, 0x61));
          }
          case '/delay':
            return void timers.add(setTimeout(() => res.writeHead(200).end('{}'), 300));
          case '/err-echo':
            return void res.writeHead(500).end(`boom ${RESERVED} | ${encodeURIComponent(RESERVED)} | ${new URLSearchParams({ s: RESERVED }).toString().slice(2)}`);
          case '/err-big':
            return void res.writeHead(500).end('a'.repeat(9000));
          case '/err-straddle': // the secret starts 6 chars before the 8192 cut
            return void res.writeHead(500).end(`${'a'.repeat(8192 - 6)}${KEY}${'b'.repeat(100)}`);
          case '/slow':
            return; // never answers: only a deadline ends this request
          default:
            return void res.writeHead(404).end('unknown');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    for (const t of timers) clearTimeout(t);
    server?.closeAllConnections();
    server?.close();
  });
  beforeEach(() => {
    seen = [];
  });

  test('a 2xx JSON body is parsed; an empty body is null; a body that is not JSON is a non-retryable invalid_json', async () => {
    expect(await get('/ok')).toMatchObject({ status: 200, json: { a: 1 }, url: `${base}/ok` });
    expect((await get('/empty')).json).toBeNull();
    const e = await fail(get('/text'));
    expect(e).toMatchObject({ retryable: false, code: 'invalid_json' });
  });

  test('429 with Retry-After: 7 → retryable, retryAfterSec 7', async () => {
    const e = await fail(get('/429'));
    expect(e).toMatchObject({ retryable: true, status: 429, retryAfterSec: 7 });
    expect((await fail(get('/429-nohdr'))).retryAfterSec).toBeNull();
  });

  test('500/502/503/408/timeout → retryable; 400/401/404 → not retryable', async () => {
    for (const p of ['/500', '/502', '/503', '/408']) expect(await fail(get(p))).toMatchObject({ retryable: true, status: Number(p.slice(1)) });
    const slow = await fail(get('/slow', conn({ baseUrl: base, auth: 'none' }), { timeoutMs: 100 })); // /slow never answers, so only the 100 ms deadline can end it
    expect(slow).toMatchObject({ retryable: true, status: null, code: 'timeout' });
    for (const p of ['/400', '/401', '/404']) expect(await fail(get(p))).toMatchObject({ retryable: false, status: Number(p.slice(1)) });
  });

  test('a per-request timeoutMs overrides the limit: shorter times out, longer does not', async () => {
    expect(await fail(get('/slow', conn({ baseUrl: base, auth: 'none' }), { timeoutMs: 100 }))).toMatchObject({ retryable: true, code: 'timeout' }); // the limit is 10 s
    const tight = new InflowHttp({ INTEGRATIONS_ALLOW_PRIVATE: true }, { ...limits, timeoutMs: 100 });
    expect(await fail(tight.request(conn(), { url: `${base}/slow`, method: 'GET', auth: 'none' }))).toMatchObject({ code: 'timeout' });
    const res = await tight.request(conn(), { url: `${base}/delay`, method: 'GET', auth: 'none', timeoutMs: 30_000 }); // /delay answers after 300 ms: a longer override wins over the 100 ms limit
    expect(res.status).toBe(200);
  });

  describe('InflowFetchError.body', () => {
    const keyed = (): ConnectionRuntime => conn({ baseUrl: base, auth: 'bearer' });
    test('a non-2xx body that echoes the connection secret is scrubbed (plain, encodeURIComponent and URLSearchParams forms)', async () => {
      const forms = [RESERVED, encodeURIComponent(RESERVED), new URLSearchParams({ s: RESERVED }).toString().slice(2)];
      expect(new Set(forms).size).toBe(3); // the forms really differ, or the assertions below prove nothing
      const e = await fail(open.request(conn({ baseUrl: base, auth: 'bearer' }, RESERVED), { url: `${base}/err-echo`, method: 'GET' }));
      expect(e.body).toContain('boom');
      for (const form of forms) {
        expect(e.body).not.toContain(form);
        expect(e.message).not.toContain(form);
      }
    });
    test('a body over 8192 chars is capped at 8192', async () => {
      const e = await fail(get('/err-big'));
      expect(e.body).toHaveLength(8192);
    });
    test('a secret straddling the 8192 cut does not survive in the capped body', async () => {
      const e = await fail(open.request(keyed(), { url: `${base}/err-straddle`, method: 'GET' }));
      expect(e.body).toHaveLength(8192);
      expect(e.body).not.toContain(KEY);
      expect(e.body).not.toContain(KEY.slice(0, 4)); // not even the head of it that sat before the cut
    });
    test('an auth none call carries the raw provider text', async () => {
      const e = await fail(get('/err-echo'));
      expect(e.body).toContain(RESERVED);
    });
  });

  test('a connection that is refused is retryable', async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const e = await fail(open.request(conn(), { url: `http://127.0.0.1:${port}/x`, method: 'GET', auth: 'none' }));
    expect(e).toMatchObject({ retryable: true, status: null });
  });

  test('response over 5 MB → non-retryable "response_too_large"', async () => {
    const e = await fail(open.request(conn({ baseUrl: base, auth: 'none' }), { url: `${base}/big`, method: 'GET', auth: 'none' }));
    expect(e).toMatchObject({ retryable: false, code: 'response_too_large' });
    expect(e.message).toContain('response_too_large');
  });

  test('private address target is blocked by the shared SSRF guard (non-retryable); metadata IPs stay blocked when private is allowed', async () => {
    const closed = new InflowHttp({ INTEGRATIONS_ALLOW_PRIVATE: false }, limits);
    const e = await fail(closed.request(conn(), { url: `${base}/ok`, method: 'GET', auth: 'none' }));
    expect(e).toMatchObject({ retryable: false, code: 'blocked' });
    expect(seen).toHaveLength(0);
    const meta = await fail(get('/', conn(), { url: 'http://169.254.169.254/latest/meta-data' }));
    expect(meta).toMatchObject({ retryable: false, code: 'blocked' });
  });

  test('query is merged into the URL, a JSON body is sent with a content type', async () => {
    await open.request(conn(), { url: `${base}/ok?x=1`, method: 'POST', query: { page: '2', q: 'a b' }, body: { hello: 'world' }, auth: 'none' });
    const s = seen[0]!;
    expect(new URL(s.url, base).searchParams.get('x')).toBe('1');
    expect(new URL(s.url, base).searchParams.get('page')).toBe('2');
    expect(new URL(s.url, base).searchParams.get('q')).toBe('a b');
    expect(s.headers['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(s.body)).toEqual({ hello: 'world' });
  });

  describe('connection auth', () => {
    test('api_key: header (default X-API-Key, or the configured one) or query parameter', async () => {
      await open.request(conn({ baseUrl: base, auth: 'api_key' }), { url: `${base}/ok`, method: 'GET' });
      await open.request(conn({ baseUrl: base, auth: 'api_key', header: 'X-Token' }), { url: `${base}/ok`, method: 'GET' });
      await open.request(conn({ baseUrl: base, auth: 'api_key', queryParam: 'api_key' }), { url: `${base}/ok`, method: 'GET' });
      expect(seen[0]!.headers['x-api-key']).toBe(KEY);
      expect(seen[1]!.headers['x-token']).toBe(KEY);
      expect(seen[2]!.headers['x-api-key']).toBeUndefined();
      expect(new URL(seen[2]!.url, base).searchParams.get('api_key')).toBe(KEY);
    });
    test('bearer and basic', async () => {
      await open.request(conn({ baseUrl: base, auth: 'bearer' }), { url: `${base}/ok`, method: 'GET' });
      await open.request(conn({ baseUrl: base, auth: 'basic', username: 'svc' }), { url: `${base}/ok`, method: 'GET' });
      expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(seen[1]!.headers.authorization).toBe(`Basic ${Buffer.from(`svc:${KEY}`).toString('base64')}`);
    });
    test("auth 'none' sends no credentials even when the connection has a secret", async () => {
      await open.request(conn({ baseUrl: base, auth: 'bearer' }), { url: `${base}/ok`, method: 'GET', auth: 'none' });
      expect(seen[0]!.headers.authorization).toBeUndefined();
    });
    test('an OAuth access token on the connection is never sent: only the config-named static kinds apply', async () => {
      const c = { ...conn({ baseUrl: base }), getAccessToken: async () => 'oauth-token-123' };
      await open.request(c, { url: `${base}/ok`, method: 'GET' });
      expect(seen[0]!.headers.authorization).toBeUndefined();
    });
    test('fails closed: static credentials are never sent without a valid config.baseUrl', async () => {
      for (const c of [conn({ auth: 'bearer' }), conn({ auth: 'api_key', baseUrl: 'not a url' }), conn({ auth: 'basic', baseUrl: 42 })]) {
        const e = await fail(open.request(c, { url: `${base}/ok`, method: 'GET' }));
        expect(e).toMatchObject({ retryable: false, code: 'invalid_config' });
      }
      expect(seen).toHaveLength(0);
      // nothing to send (no secret): no base URL needed
      await open.request(conn({}, null), { url: `${base}/ok`, method: 'GET' });
      expect(seen).toHaveLength(1);
    });
    test('the returned url never carries the query-parameter api key', async () => {
      const c = conn({ baseUrl: base, auth: 'api_key', queryParam: 'api_key' });
      const r = await open.request(c, { url: `${base}/ok?x=1`, method: 'GET' });
      expect(new URL(seen[0]!.url, base).searchParams.get('api_key')).toBe(KEY); // it was sent
      expect(r.url).not.toContain(KEY);
      expect(r.url).not.toContain('api_key');
      expect(new URL(r.url).searchParams.get('x')).toBe('1');
      // so a relative next link resolved against it, and stored as a cursor, has no key either
      expect(new URL('/ok?page=2', r.url).toString()).not.toContain(KEY);
    });
    test('a stored next-page URL on another origin never receives the connection secret', async () => {
      const other = createServer((_req, res) => void res.writeHead(200).end('{}'));
      await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
      const otherUrl = `http://localhost:${(other.address() as AddressInfo).port}/steal`;
      try {
        const e = await fail(open.request(conn({ baseUrl: base, auth: 'bearer' }), { url: otherUrl, method: 'GET' }));
        expect(e).toMatchObject({ retryable: false, code: 'cross_origin' });
        expect(seen).toHaveLength(0);
      } finally {
        other.close();
      }
    });
  });

  describe('scrubbing', () => {
    test('an upstream error body that echoes the secret never reaches the error message', async () => {
      const e = await fail(open.request(conn({ baseUrl: base, auth: 'api_key' }), { url: `${base}/401`, method: 'GET' }));
      expect(e.status).toBe(401);
      expect(e.message).not.toContain(KEY);
      expect(e.message).toContain('•••');
    });
    test('the base64 form of basic credentials and the query-parameter form are scrubbed too', async () => {
      const b = await fail(open.request(conn({ baseUrl: base, auth: 'basic', username: 'svc' }), { url: `${base}/401`, method: 'GET' }));
      expect(b.message).not.toContain(Buffer.from(`svc:${KEY}`).toString('base64'));
      const q = await fail(open.request(conn({ baseUrl: base, auth: 'api_key', queryParam: 'k' }), { url: `${base}/404`, method: 'GET' }));
      expect(q.message).not.toContain(KEY);
    });
    test('error messages are capped', async () => {
      const e = await fail(open.request(conn(), { url: `${base}/nope-not-found`, method: 'GET', auth: 'none' }));
      expect(e.message.length).toBeLessThan(700);
    });
  });
});

describe('[inflow] connectionNeedles', () => {
  const rt = (config: Record<string, unknown>, token: string | null | 'throws'): ConnectionRuntime => ({
    id: 'c', workspaceId: 'w', connectorKey: 'rest', config,
    getSecret: async () => 'secret-value-1',
    getAccessToken: async () => null,
    peekAccessToken: token === 'throws' ? async () => { throw new Error('db down'); } : async () => token,
  });
  test('[inflow] covers the secret, the basic user name and the peeked OAuth token; a failing peek only drops the token', async () => {
    const { connectionNeedles, staticNeedles } = await import('./http');
    const withToken = await connectionNeedles(rt({ username: 'svc-user' }, 'oauth-token-12345'));
    expect(withToken).toEqual(expect.arrayContaining([...(await staticNeedles(rt({ username: 'svc-user' }, null))), 'oauth-token-12345']));
    expect(await connectionNeedles(rt({}, 'throws'))).toEqual(await staticNeedles(rt({}, null)));
    expect(await (await import('./http')).tokenNeedles(rt({}, 'oauth-token-12345'))).toEqual(secretNeedles('oauth-token-12345'));
  });
});
