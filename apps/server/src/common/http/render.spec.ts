import type { ConnectorDTO, IntegrationOperation } from '@wb/types';
import {
  getJsonPath,
  InputError,
  isJsonContentType,
  isSuccess,
  MAX_INPUT_BYTES,
  mapResponse,
  parseBody,
  renderPath,
  renderRequest,
} from './render';

// Ported from v2 main:packages/core/src/server/integrations/integrations.test.ts ("render:", "mapping and success
// condition", dot-segment and "handler: only an application/json media type" cases) plus Track N Task 8b.
// v2's validateInputs is not ported: Track O replaces it with the typed input contract.

type Conn = Pick<ConnectorDTO, 'baseUrl' | 'authType' | 'authConfig' | 'defaultHeaders'>;
type Op = Pick<IntegrationOperation, 'method' | 'path' | 'query' | 'headers' | 'body'>;

const connector: Conn = {
  baseUrl: 'https://api.example.com/v1/',
  authType: 'none',
  authConfig: {},
  defaultHeaders: { 'X-Client': 'wb' },
};
const operation: Op = {
  method: 'POST',
  path: '/items/{{inputs.id}}',
  query: { q: '{{inputs.q}}', tags: '{{inputs.tags}}', empty: '{{inputs.none}}' },
  headers: { 'X-Trace': 't-{{inputs.id}}' },
  body: { id: '{{inputs.id}}', n: '{{inputs.n}}', note: 'for {{inputs.q}}', fixed: true },
};
const conn = (o: Partial<Conn> = {}): Conn => ({ ...connector, ...o });
const op = (o: Partial<Op> = {}): Op => ({ ...operation, ...o });

describe('[security] request rendering and path traversal', () => {
  test('exports the frozen input limit', () => expect(MAX_INPUT_BYTES).toBe(32 * 1024));

  test('path tokens are URL-encoded', () => expect(renderPath('/a/{{inputs.x}}', { inputs: { x: 'b/c?d' } })).toBe('/a/b%2Fc%3Fd'));

  test('a path input of . or .. is refused', () => {
    for (const x of ['.', '..']) expect(() => renderPath('/items/{{inputs.x}}', { inputs: { x } })).toThrow("A path input can't be . or ..");
    for (const x of ['.', '..']) expect(() => renderPath('/items/{{inputs.x}}', { inputs: { x } })).toThrow(InputError);
  });

  test('the rendered URL keeps the base origin and stays under the base path', () => {
    for (const path of ['//evil.example.com/x', '@evil.example.com/x']) {
      expect(() => renderRequest(conn({ baseUrl: 'https://api.example.com/v1/' }), op({ path }), {}, null)).toThrow(InputError);
    }
  });

  test("path tokens can't escape the origin (v2)", () => {
    const r = renderRequest(connector, op({ path: '/{{inputs.id}}' }), { id: '..%2F..%2Fadmin' }, null);
    expect(r.url.startsWith('https://api.example.com/v1/')).toBe(true);
    // v2 kept the host for these static paths; v3 refuses them outright (Task 8b), with or without a base path.
    for (const path of ['//evil.example.com/x', '\\\\evil.example.com/x', '@evil.example.com/x']) {
      expect(() => renderRequest(conn({ baseUrl: 'https://api.example.com' }), op({ path }), { id: '1' }, null)).toThrow(InputError);
    }
    for (const path of ['/{{inputs.id}}', '{{inputs.id}}', '/@scope/{{inputs.id}}']) {
      const x = renderRequest(conn({ baseUrl: 'https://api.example.com' }), op({ path }), { id: '//evil.example.com' }, null);
      expect(new URL(x.url).host).toBe('api.example.com');
    }
    const at = renderRequest(connector, op({ path: '/{{inputs.id}}' }), { id: '@evil.example.com' }, null);
    expect(new URL(at.url).host).toBe('api.example.com');
    expect(() => renderRequest(conn({ baseUrl: 'not a url' }), operation, { id: '1' }, null)).toThrow();
  });

  test("dot-segment inputs can't walk out of the base path", () => {
    const scoped = conn({ baseUrl: 'https://api.example.com/v1/tenant/42' });
    const p = op({ path: '/items/{{inputs.id}}/detail' });
    for (const id of ['..', '.']) expect(() => renderRequest(scoped, p, { id }, null)).toThrow(/can't be \. or \.\./);
    // Encoded or embedded dots stay inside the segment.
    for (const id of ['%2e%2e', '../..', '.%2E', '...', 'a..b']) {
      const r = renderRequest(scoped, p, { id }, null);
      expect(new URL(r.url).pathname.startsWith('/v1/tenant/42/items/')).toBe(true);
    }
    // A static path that climbs out of the base path is refused too.
    expect(() => renderRequest(scoped, op({ path: '/../../admin' }), { id: '1' }, null)).toThrow(/base path/);
  });

  test('templates keep types, mixed text interpolates, GET sends no body, headers cannot inject new lines', () => {
    const r = renderRequest(connector, operation, { id: 'A 1', n: 3, q: 'chairs', tags: ['x', 'y'] }, null);
    const url = new URL(r.url);
    expect(url.pathname).toBe('/v1/items/A%201');
    expect(url.searchParams.get('q')).toBe('chairs');
    expect(url.searchParams.getAll('tags')).toEqual(['x', 'y']);
    expect(url.searchParams.has('empty')).toBe(false);
    expect(r.headers['X-Client']).toBe('wb');
    expect(r.headers['X-Trace']).toBe('t-A 1');
    expect(r.headers['Content-Type']).toBe('application/json');
    expect(r.headers.Accept).toBe('application/json');
    expect(JSON.parse(r.body as string)).toEqual({ id: 'A 1', n: 3, note: 'for chairs', fixed: true });
    expect(r.method).toBe('POST');
    expect(r.safeUrl).toBe(r.url);

    expect(renderRequest(connector, op({ method: 'GET' }), { id: '1' }, null).body).toBeNull();

    const inj = renderRequest(connector, op({ headers: { 'X-Trace': '{{inputs.v}}' } }), { id: '1', v: 'a\r\nb' }, null);
    expect(inj.headers['X-Trace']).toBe('a  b');
    const inj2 = renderRequest(connector, operation, { id: '1\r\nX-Evil: 1' }, null);
    expect(inj2.headers['X-Trace'].includes('\n')).toBe(false);
  });

  test('a string body is sent as text/plain; an explicit Content-Type wins', () => {
    const t = renderRequest(connector, op({ body: 'hello {{inputs.id}}' }), { id: '7' }, null);
    expect(t.body).toBe('hello 7');
    expect(t.headers['Content-Type']).toBe('text/plain; charset=utf-8');
    const x = renderRequest(connector, op({ headers: { 'content-type': 'application/vnd.x+json' } }), { id: '7' }, null);
    expect(x.headers['content-type']).toBe('application/vnd.x+json');
    expect(x.headers['Content-Type']).toBeUndefined();
  });

  test('auth types inject the secret; api_key_query is masked in safeUrl', () => {
    expect(renderRequest(conn({ authType: 'api_key_header' }), op(), {}, 's3cret').headers['X-API-Key']).toBe('s3cret');
    expect(renderRequest(conn({ authType: 'api_key_header', authConfig: { header: 'X-Key' } }), op(), {}, 's3').headers['X-Key']).toBe('s3');
    const q = renderRequest(conn({ authType: 'api_key_query', authConfig: { param: 'key' } }), op(), {}, 's3cret');
    expect(new URL(q.url).searchParams.get('key')).toBe('s3cret');
    expect(new URL(q.safeUrl).searchParams.get('key')).toBe('•••');
    expect(renderRequest(conn({ authType: 'bearer' }), op(), {}, 'tok').headers.Authorization).toBe('Bearer tok');
    expect(renderRequest(conn({ authType: 'basic', authConfig: { username: 'u' } }), op(), {}, 'pw12').headers.Authorization).toBe(
      `Basic ${Buffer.from('u:pw12').toString('base64')}`,
    );
    expect(() => renderRequest(conn({ authType: 'bearer' }), op(), { id: '1' }, null)).toThrow(/no secret/);
  });

  test('success condition defaults to 2xx; output mapping {} passes the body through', () => {
    expect(isSuccess(null, 204, null)).toBe(true);
    expect(isSuccess(null, 404, null)).toBe(false);
    expect(mapResponse({ a: 1 }, {})).toEqual({ a: 1 });
  });

  test('mapping, JSONLogic success conditions and body parsing (v2)', () => {
    const body = { data: { city: 'Pune', items: [{ id: 1 }] }, valid: false };
    expect(mapResponse(body, { city: '$.data.city', first: '$.data.items[0].id', nope: '$.x' })).toEqual({ city: 'Pune', first: 1, nope: null });
    expect(mapResponse(body, {})).toEqual(body);
    expect(isSuccess({ '==': [{ var: 'body.valid' }, true] }, 200, body)).toBe(false);
    expect(isSuccess({ and: [{ '<': [{ var: 'status' }, 300] }, { '!': { var: 'body.valid' } }] }, 200, body)).toBe(true);
    expect(getJsonPath(body, '$.data.city')).toBe('Pune');
    expect(parseBody('{"a":1}', 'text/plain')).toEqual({ a: 1 });
    expect(parseBody('hello', 'text/plain')).toBe('hello');
    expect(parseBody('', 'application/json')).toBeNull();
  });

  test('output mapping reads only JSON data and never touches prototypes', () => {
    const body = JSON.parse('{"a":{"b":1},"__proto__":{"own":true}}');
    expect(mapResponse(body, { c: '$.constructor', p: '$.__proto__.constructor', h: '$.a.hasOwnProperty', o: '$.__proto__' })).toEqual({
      c: null,
      p: null,
      h: null,
      o: { own: true },
    });
    expect(mapResponse({ a: 1 }, { x: '$.__proto__' })).toEqual({ x: null });
    const m = mapResponse({ a: { b: 1 } }, JSON.parse('{"__proto__":"$.a"}')) as Record<string, unknown>;
    expect(Object.getPrototypeOf(m)).toBe(Object.prototype);
    expect(Object.keys(m)).toEqual(['__proto__']);
    expect(JSON.stringify(m)).toBe('{"__proto__":{"b":1}}');
    expect(({} as Record<string, unknown>).b).toBeUndefined();
  });

  test('an invalid base URL is an InputError', () => {
    expect(() => renderRequest(conn({ baseUrl: 'not a url' }), operation, { id: '1' }, null)).toThrow(InputError);
  });

  test('static paths with encoded or backslash dot segments stay under the base path', () => {
    const scoped = conn({ baseUrl: 'https://api.example.com/v1/tenant/42' });
    for (const path of ['/%2e%2e/admin', '/%2E./admin', '/.%2e/.%2e/admin', '\\..\\..\\admin']) {
      expect(() => renderRequest(scoped, op({ path }), { id: '1' }, null)).toThrow(/base path/);
    }
    const r = renderRequest(scoped, op({ path: '/items/{{inputs.id}}' }), { id: '..\\..\\admin' }, null);
    expect(new URL(r.url).pathname).toBe('/v1/tenant/42/items/..%5C..%5Cadmin');
  });

  test('only an application/json media type counts as JSON', () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('Application/JSON; charset=utf-8')).toBe(true);
    expect(isJsonContentType('text/plain; x=application/json')).toBe(false);
    expect(isJsonContentType('application/json-patch+json')).toBe(false);
    expect(isJsonContentType(null)).toBe(false);
  });
});

describe('[integrations] isSuccess with a rule that errors', () => {
  it('is not a success when the condition uses an unknown operator', () => {
    expect(isSuccess({ nope: [1] }, 200, {})).toBe(false);
    expect(isSuccess({ or: [{ nope: [1] }, true] }, 200, {})).toBe(false);
  });
});
