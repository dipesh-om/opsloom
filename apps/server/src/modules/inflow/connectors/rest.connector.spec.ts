import type { StreamManifest } from '@wb/types';
import type { ConnectionRuntime, FetchContext, InflowHttpClient } from '../registry/connector';
import { REST_MANIFEST } from '../registry/manifests';
import { InflowFetchError } from '../runtime/errors';
import { RestConnector } from './rest.connector';

type Req = Parameters<InflowHttpClient['request']>[1];

describe('[inflow] REST connector (unit)', () => {
  const stream = REST_MANIFEST.streams[0] as StreamManifest;
  let calls: { id: string; req: Req }[];
  let answer: (req: Req) => { status?: number; headers?: Record<string, string>; json?: unknown } | Error;
  const http: InflowHttpClient = {
    async request(conn, req) {
      calls.push({ id: conn.id, req });
      const a = answer(req);
      if (a instanceof Error) throw a;
      return { status: a.status ?? 200, headers: a.headers ?? {}, json: a.json ?? null, url: req.url };
    },
  };
  const conn = (config: Record<string, unknown>, secret: string | null = 'sec-123456', id = 'c1'): ConnectionRuntime => ({
    id,
    workspaceId: 'w',
    connectorKey: 'rest',
    config,
    getSecret: async () => secret,
    getAccessToken: async () => null,
  });
  const ctx = (c: ConnectionRuntime, params: Record<string, unknown>, over: Partial<FetchContext> = {}): FetchContext => ({
    connection: c,
    stream,
    params,
    mode: 'full',
    cursorValue: null,
    page: { pageNo: 0, token: null },
    http,
    ...over,
  });
  const BASE = 'http://up.test/api';
  const noAuth = { baseUrl: BASE, auth: 'none' };
  let rest: RestConnector;
  beforeEach(() => {
    calls = [];
    answer = () => ({ json: { data: [] } });
    rest = new RestConnector();
  });

  test('manifest is the built-in rest manifest', () => {
    expect(rest.manifest).toBe(REST_MANIFEST);
  });

  test('none pagination (the stream default): one call, no next page, records at recordPath', async () => {
    answer = () => ({ json: { data: [{ id: 1 }, { id: 2 }] } });
    const r = await rest.fetchPage(ctx(conn(noAuth), { path: '/things', recordPath: '$.data' }));
    expect(r).toEqual({ records: [{ id: 1 }, { id: 2 }], next: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.req).toMatchObject({ url: `${BASE}/things`, method: 'GET', query: {} });
  });

  test('page 0 reads params.pagination before the stream pagination; the next page comes from the same strategy', async () => {
    answer = () => ({ json: { data: [{ id: 1 }, { id: 2 }] } });
    const pagination = { kind: 'page', param: 'page', sizeParam: 'size' };
    const r = await rest.fetchPage(ctx(conn(noAuth), { path: '/p', recordPath: '$.data', pagination, pageSize: 2 }, { page: { pageNo: 0, token: 1 } }));
    expect(calls[0]!.req.query).toEqual({ page: '1', size: '2' });
    expect(r.next).toEqual({ pageNo: 1, token: 2 });
  });

  test('a link_header follow-up fetches the stored absolute URL verbatim, without extra query', async () => {
    const pagination = { kind: 'link_header' };
    await rest.fetchPage(ctx(conn(noAuth), { path: '/l', query: { a: 'b' }, pagination }, { page: { pageNo: 1, token: `${BASE}/l?page=2` } }));
    expect(calls[0]!.req).toMatchObject({ url: `${BASE}/l?page=2`, query: {} });
  });

  test('query templates render over {cursor, config}; a cursor-only template with no cursor omits the parameter', async () => {
    const c = conn({ ...noAuth, tenant: 'acme' });
    const params = { path: '/i', query: { since: '{{cursor}}', tenant: '{{config.tenant}}', tag: 'v-{{cursor}}', fixed: 'x' } };
    await rest.fetchPage(ctx(c, params, { mode: 'incremental', cursorValue: '2026-09-01T00:10:00Z' }));
    expect(calls[0]!.req.query).toEqual({ since: '2026-09-01T00:10:00Z', tenant: 'acme', tag: 'v-2026-09-01T00:10:00Z', fixed: 'x' });
    await rest.fetchPage(ctx(c, params, { mode: 'incremental', cursorValue: null }));
    expect(calls[1]!.req.query).toEqual({ tenant: 'acme', tag: 'v-', fixed: 'x' });
  });

  test('pagination parameters win over a template of the same name', async () => {
    const pagination = { kind: 'page', param: 'page' };
    await rest.fetchPage(ctx(conn(noAuth), { path: '/i', query: { page: '99' }, pagination }, { page: { pageNo: 0, token: 1 } }));
    expect(calls[0]!.req.query).toEqual({ page: '1' });
  });

  test('POST with a JSON body: templates are rendered in it, and the method is passed through', async () => {
    await rest.fetchPage(ctx(conn(noAuth), { path: '/search', method: 'POST', body: { filter: { since: '{{cursor}}' }, n: 3 } }, { cursorValue: 'c7' }));
    expect(calls[0]!.req).toMatchObject({ method: 'POST', body: { filter: { since: 'c7' }, n: 3 } });
  });

  test('a path that does not start with "/", a bad method or page size, or no base URL is invalid_config', async () => {
    const bad = async (c: ConnectionRuntime, params: Record<string, unknown>) => rest.fetchPage(ctx(c, params));
    await expect(bad(conn(noAuth), { path: 'things' })).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(bad(conn(noAuth), {})).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(bad(conn(noAuth), { path: '/x', method: 'PUT' })).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(bad(conn(noAuth), { path: '/x', pageSize: 1001 })).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(bad(conn(noAuth), { path: '/x', pageSize: 0 })).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(bad(conn({ auth: 'none' }), { path: '/x' })).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(bad(conn({ baseUrl: 'not a url', auth: 'none' }), { path: '/x' })).rejects.toMatchObject({ code: 'invalid_config' });
    expect(calls).toHaveLength(0);
  });

  test('a GET never sends a body, even when params carries one', async () => {
    await rest.fetchPage(ctx(conn(noAuth), { path: '/g', body: { a: 1 } }));
    expect(calls[0]!.req.body).toBeUndefined();
  });

  test('the method defaults to the stream method, params.method overrides it', async () => {
    await rest.fetchPage(ctx(conn(noAuth), { path: '/m', body: { a: 1 } }, { stream: { ...stream, method: 'POST' } }));
    expect(calls[0]!.req).toMatchObject({ method: 'POST', body: { a: 1 } });
    await rest.fetchPage(ctx(conn(noAuth), { path: '/m', method: 'GET' }, { stream: { ...stream, method: 'POST' } }));
    expect(calls[1]!.req.method).toBe('GET');
  });

  test('params of the wrong shape are invalid_config, before any request', async () => {
    const bad = (params: Record<string, unknown>) => expect(rest.fetchPage(ctx(conn(noAuth), { path: '/x', ...params }))).rejects.toMatchObject({ code: 'invalid_config' });
    await bad({ query: 'since={{cursor}}' });
    await bad({ query: ['a'] });
    await bad({ query: { a: 1 } });
    await bad({ recordPath: 5 });
    await bad({ recordPath: 'data[*]' });
    await bad({ pagination: { kind: 'zigzag' } });
    await bad({ pagination: 'page' });
    expect(calls).toHaveLength(0);
  });

  test('an api key query parameter echoed in a Link next URL is removed from the stored token', async () => {
    const c = conn({ baseUrl: BASE, auth: 'api_key', queryParam: 'api_key' });
    answer = () => ({ headers: { link: `<${BASE}/l?page=2&api_key=sec-123456&size=5>; rel="next"` }, json: { data: [{ id: 1 }] } });
    const r = await rest.fetchPage(ctx(c, { path: '/l', pagination: { kind: 'link_header', sizeParam: 'size' }, pageSize: 5 }));
    expect(r.next).toEqual({ pageNo: 1, token: `${BASE}/l?page=2&size=5` });
    // other auth kinds and other parameters are left alone
    const c2 = conn({ baseUrl: BASE, auth: 'bearer' });
    answer = () => ({ headers: { link: `<${BASE}/l?page=2&api_key=x>; rel="next"` }, json: { data: [{ id: 1 }] } });
    expect((await rest.fetchPage(ctx(c2, { path: '/l', pagination: { kind: 'link_header' }, pageSize: 5 }))).next).toEqual({ pageNo: 1, token: `${BASE}/l?page=2&api_key=x` });
  });

  test.each(['api_key', 'bearer', 'basic'])('%s is left to InflowHttp: no auth override, no Authorization header set by the connector', async (auth) => {
    await rest.fetchPage(ctx(conn({ baseUrl: BASE, auth }), { path: '/a' }));
    expect(calls[0]!.req.auth).toBeUndefined();
    expect(calls[0]!.req.headers).toBeUndefined();
  });

  describe('oauth2_client_credentials', () => {
    const cfg = { baseUrl: BASE, auth: 'oauth2_client_credentials', tokenUrl: 'http://up.test/token', clientId: 'cid', scope: 'read' };
    let issued: number;
    let expiresIn: number;
    beforeEach(() => {
      issued = 0;
      expiresIn = 3600;
      answer = (req) => (req.url === cfg.tokenUrl ? { json: { access_token: `tok-${++issued}`, expires_in: expiresIn } } : { json: { data: [] } });
    });
    const dataCalls = () => calls.filter((c) => c.req.url !== cfg.tokenUrl);
    const tokenCalls = () => calls.filter((c) => c.req.url === cfg.tokenUrl);

    test('exchanges the secret for a token, sends it as a bearer with auth none, and asks the token URL with auth none', async () => {
      await rest.fetchPage(ctx(conn(cfg), { path: '/a' }));
      const t = tokenCalls()[0]!.req;
      expect(t).toMatchObject({ method: 'POST', auth: 'none', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      expect(new URLSearchParams(t.body as string).toString()).toBe('grant_type=client_credentials&client_id=cid&client_secret=sec-123456&scope=read');
      expect(dataCalls()[0]!.req).toMatchObject({ auth: 'none', headers: { Authorization: 'Bearer tok-1' } });
    });

    test('caches the token per connection, and refetches for another connection or a rotated secret', async () => {
      await rest.fetchPage(ctx(conn(cfg), { path: '/a' }));
      await rest.fetchPage(ctx(conn(cfg), { path: '/a' }));
      expect(tokenCalls()).toHaveLength(1);
      await rest.fetchPage(ctx(conn(cfg, 'sec-654321'), { path: '/a' }));
      expect(tokenCalls()).toHaveLength(2);
      await rest.fetchPage(ctx(conn(cfg, 'sec-654321', 'c2'), { path: '/a' }));
      expect(tokenCalls()).toHaveLength(3);
    });

    test('a token that expires within 60 s is not reused', async () => {
      expiresIn = 30;
      await rest.fetchPage(ctx(conn(cfg), { path: '/a' }));
      await rest.fetchPage(ctx(conn(cfg), { path: '/a' }));
      expect(tokenCalls()).toHaveLength(2);
      expect(dataCalls().map((c) => c.req.headers)).toEqual([{ Authorization: 'Bearer tok-1' }, { Authorization: 'Bearer tok-2' }]);
    });

    test('a 401 with a cached token drops it and retries once with a fresh token', async () => {
      await rest.fetchPage(ctx(conn(cfg), { path: '/a' })); // tok-1 cached
      let revoked = true;
      answer = (req) => {
        if (req.url === cfg.tokenUrl) return { json: { access_token: `tok-${++issued}`, expires_in: 3600 } };
        if (revoked && req.headers?.Authorization === 'Bearer tok-1') {
          revoked = false;
          return new InflowFetchError('HTTP 401: revoked', { status: 401, code: 'http_error' });
        }
        return { json: { data: [{ id: 9 }] } };
      };
      const r = await rest.fetchPage(ctx(conn(cfg), { path: '/a', recordPath: '$.data' }));
      expect(r.records).toEqual([{ id: 9 }]);
      expect(tokenCalls()).toHaveLength(2);
      await rest.fetchPage(ctx(conn(cfg), { path: '/a' }));
      expect(tokenCalls()).toHaveLength(2); // the fresh token is cached again
    });

    test('a 403 with a token that was just issued is not retried; the token is dropped so the next call re-fetches', async () => {
      answer = (req) => (req.url === cfg.tokenUrl ? { json: { access_token: `tok-${++issued}`, expires_in: 3600 } } : new InflowFetchError('HTTP 403: no', { status: 403, code: 'http_error' }));
      await expect(rest.fetchPage(ctx(conn(cfg), { path: '/a' }))).rejects.toMatchObject({ status: 403 });
      expect(dataCalls()).toHaveLength(1);
      await expect(rest.fetchPage(ctx(conn(cfg), { path: '/a' }))).rejects.toMatchObject({ status: 403 });
      expect(tokenCalls()).toHaveLength(2);
    });

    test('the token cache is capped and expired entries are dropped', async () => {
      const small = new RestConnector({ maxTokens: 2 });
      for (const id of ['a', 'b', 'c']) await small.fetchPage(ctx(conn(cfg, 'sec-123456', id), { path: '/a' }));
      expect(tokenCalls()).toHaveLength(3);
      await small.fetchPage(ctx(conn(cfg, 'sec-123456', 'c'), { path: '/a' })); // still cached
      expect(tokenCalls()).toHaveLength(3);
      await small.fetchPage(ctx(conn(cfg, 'sec-123456', 'a'), { path: '/a' })); // evicted, fetched again
      expect(tokenCalls()).toHaveLength(4);
    });

    test('an error from the token endpoint echoing the secret is scrubbed and keeps its classification', async () => {
      answer = () => new InflowFetchError('HTTP 401: bad client_secret=sec-123456', { status: 401, code: 'http_error' });
      const e = await rest.fetchPage(ctx(conn(cfg), { path: '/a' })).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(InflowFetchError);
      expect((e as InflowFetchError).message).toBe('HTTP 401: bad client_secret=•••');
      expect(e as InflowFetchError).toMatchObject({ status: 401, code: 'http_error', retryable: false });
    });

    test('an error from the data call echoing the access token is scrubbed', async () => {
      answer = (req) => (req.url === cfg.tokenUrl ? { json: { access_token: 'tok-secret-99', expires_in: 3600 } } : new InflowFetchError('HTTP 500: token tok-secret-99', { retryable: true, status: 500 }));
      const e = (await rest.fetchPage(ctx(conn(cfg), { path: '/a' })).catch((x: unknown) => x)) as InflowFetchError;
      expect(e.message).toBe('HTTP 500: token •••');
      expect(e.retryable).toBe(true);
    });

    test('missing tokenUrl, clientId or secret, or a response without access_token, fail without a request to the data path', async () => {
      await expect(rest.fetchPage(ctx(conn({ ...cfg, tokenUrl: undefined }), { path: '/a' }))).rejects.toMatchObject({ code: 'invalid_config' });
      await expect(rest.fetchPage(ctx(conn({ ...cfg, clientId: undefined }), { path: '/a' }))).rejects.toMatchObject({ code: 'invalid_config' });
      await expect(rest.fetchPage(ctx(conn(cfg, null), { path: '/a' }))).rejects.toMatchObject({ code: 'invalid_config' });
      answer = () => ({ json: { nope: true } });
      await expect(rest.fetchPage(ctx(conn(cfg), { path: '/a' }))).rejects.toMatchObject({ code: 'invalid_token_response' });
      expect(dataCalls()).toHaveLength(0);
    });
  });

  describe('test()', () => {
    test('calls the base URL root and reports ok, status, sample count and duration', async () => {
      answer = () => ({ json: [1, 2, 3] });
      const r = await rest.test({ connection: conn(noAuth), http });
      expect(calls[0]!.req).toMatchObject({ url: `${BASE}/`, method: 'GET' });
      expect(r).toMatchObject({ ok: true, status: 200, sampleCount: 3 });
      expect(r.durationMs).toBeGreaterThanOrEqual(0);
    });

    test('an upstream failure is a result, not a throw; the message is whatever InflowHttp scrubbed', async () => {
      answer = () => new InflowFetchError('HTTP 401: nope', { status: 401 });
      expect(await rest.test({ connection: conn(noAuth), http })).toMatchObject({ ok: false, status: 401, message: 'HTTP 401: nope', sampleCount: null });
      answer = () => new InflowFetchError('Request failed: ECONNREFUSED', { retryable: true });
      expect(await rest.test({ connection: conn(noAuth), http })).toMatchObject({ ok: false, status: null });
    });

    test('a connection without a base URL is ok false', async () => {
      expect(await rest.test({ connection: conn({ auth: 'none' }), http })).toMatchObject({ ok: false, status: null });
    });
  });
});
