import { makeScrubber, sanitizeForLedger } from './ledger-scrub';
import type { ConnectorDTO, IntegrationOperation, TypeSchema } from '@wb/types';
import { PlatformError } from '../../common/errors';
import { RetryLaterError } from '../jobs/retry-later.error';
import type { HttpRequest, HttpResult } from '../../common/http/transport';
import { UpstreamError } from '../../common/http/transport';
import { BlockedRequestError } from '../../common/http/ssrf';
import type { TenantContext } from '../../common/request-context';
import { IntegrationsService, type ExecuteCall, type RunReadAccess } from './integrations.service';
import type { IntegrationsRateLimiter } from './rate-limit';
import type { LedgerRow } from './ledger.service';
import { deriveInputSchema } from './operation-schema';

const SECRET = 'sk_live_ab+c/d e!';
const BASIC_B64 = Buffer.from(`svc:${SECRET}`).toString('base64');
const WS = '11111111-1111-4111-8111-111111111111';
const ROW_REF = { tableId: '22222222-2222-4222-8222-222222222222', rowId: '33333333-3333-4333-8333-333333333333' };

const ctx: TenantContext = { workspaceId: WS, requestId: 'req-1', actor: { kind: 'user', userId: '44444444-4444-4444-8444-444444444444', roles: [], attributes: {} } };

const connector = (over: Partial<ConnectorDTO> = {}): ConnectorDTO => ({
  id: 'c1', key: 'mock', name: 'Mock', description: null, baseUrl: 'http://api.test/v1', authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 5000, hasSecret: false, enabled: true, ...over,
});
const obj = (keys: string[]): TypeSchema => ({
  type: 'object', 'x-wb-type': 'object', required: keys,
  properties: Object.fromEntries(keys.map((k) => [k, { type: 'string', 'x-wb-type': 'text' } as TypeSchema])),
});
const inputs = [{ key: 'pin', label: 'Pin', type: 'string' as const, required: true }];
const operation = (over: Partial<IntegrationOperation> = {}): IntegrationOperation => ({
  id: 'o1', connectorId: 'c1', key: 'pincode', name: 'Pincode', description: null, method: 'GET', path: '/pincode/{{inputs.pin}}', query: {}, headers: {}, body: null,
  inputs, inputSchema: deriveInputSchema(inputs), outputMapping: { city: '$.city' }, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: false, ...over,
});

interface Sent { req: HttpRequest; opts: { timeoutMs: number; allowPrivate: boolean; maxRedirects?: number; maxBytes?: number } }
interface Fixture { svc: IntegrationsService; ledger: { rows: LedgerRow[]; actors: (string | null)[] }; sent: Sent[] }

function build(opts: {
  connector?: Partial<ConnectorDTO>; op?: Partial<IntegrationOperation>; res?: HttpResult | Error | ((req: HttpRequest) => HttpResult | Error);
  ledgerFailures?: number; ledgerError?: (row: LedgerRow) => void; secret?: string | null; named?: Record<string, string>; canView?: boolean; runAccess?: RunReadAccess; allowPrivate?: boolean; limiter?: Pick<IntegrationsRateLimiter, 'take'>;
} = {}): Fixture {
  const c = connector(opts.connector);
  const op = operation(opts.op);
  const ledger = { rows: [] as LedgerRow[], actors: [] as (string | null)[] };
  const sent: Sent[] = [];
  let failures = opts.ledgerFailures ?? 0;
  const res = opts.res ?? { status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ city: 'Bengaluru' }), url: 'http://api.test/v1/pincode/560001' };
  const svc = new IntegrationsService(
    { withTenant: (_c: unknown, fn: (tx: unknown) => unknown) => fn({}), withWorker: (_ws: string, _req: string, fn: (tx: unknown) => unknown) => fn({}) } as never,
    { canView: jest.fn().mockResolvedValue(opts.canView ?? true) } as never,
    { findOperationByRef: jest.fn(async (_tx: unknown, _ws: string, ref: string) => (ref === 'mock.pincode' ? { connector: c, operation: op } : undefined)), isPackConnector: jest.fn(async () => false) } as never,
    { value: jest.fn().mockResolvedValue(opts.secret ?? null), namedValue: jest.fn(async (_tx: unknown, _ws: string, name: string) => opts.named?.[name] ?? null) } as never,
    {
      log: jest.fn(async (cx: TenantContext, row: LedgerRow) => {
        opts.ledgerError?.(row);
        if (failures-- > 0) throw new Error('ledger down');
        ledger.rows.push(row);
        ledger.actors.push(cx.actor.kind === 'user' ? cx.actor.userId : null);
        return `call-${ledger.rows.length}`;
      }),
    } as never,
    { INTEGRATIONS_ALLOW_PRIVATE: opts.allowPrivate ?? false } as never,
    opts.runAccess ?? { canRead: async () => true },
    (opts.limiter ?? { take: async () => undefined }) as IntegrationsRateLimiter,
    (async (req: HttpRequest, o: Sent['opts']) => {
      sent.push({ req, opts: o });
      const r = typeof res === 'function' ? res(req) : res;
      if (r instanceof Error) throw r;
      return r;
    }) as never,
  );
  return { svc, ledger, sent };
}

const code = (c: string) => expect.objectContaining({ code: c });
const call = (over: Partial<ExecuteCall> = {}): ExecuteCall => ({ operation: 'mock.pincode', inputs: { pin: '560001' }, context: 'form_action', ...over });

describe('[integrations] executor pipeline (unit, fake transport)', () => {
  test('happy path maps output and logs one call with context and row', async () => {
    const f = build();
    const r = await f.svc.execute(ctx, call({ rowRef: ROW_REF }));
    expect(r.output).toEqual({ city: 'Bengaluru' });
    expect(r.ok).toBe(true);
    expect(r.raw).toBeUndefined();
    expect(f.ledger.rows).toHaveLength(1);
    expect(f.ledger.rows[0]).toMatchObject({ row_id: ROW_REF.rowId, table_id: ROW_REF.tableId, context: 'form_action', connector_key: 'mock', operation_key: 'pincode', ok: true, status_code: 200 });
    expect(f.ledger.actors[0]).toBe(ctx.actor.userId);
    expect(f.sent[0].req.url).toBe('http://api.test/v1/pincode/560001');
    expect(f.sent[0].opts.maxRedirects).toBe(3);
    expect(f.sent[0].opts.maxBytes).toBe(1_048_576);
  });

  test('service identities are logged with a null actor', async () => {
    const f = build();
    await f.svc.execute({ ...ctx, actor: { kind: 'workflow', userId: null, roles: [], attributes: {} } }, call());
    expect(f.ledger.actors[0]).toBeNull();
  });

  test('success_condition false gives ok false with error_message, still a normal result', async () => {
    const f = build({ op: { successCondition: { '==': [{ var: 'status' }, 404] }, errorMessage: 'Pincode not found' } });
    const r = await f.svc.execute(ctx, call());
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Pincode not found');
    expect(f.ledger.rows[0].ok).toBe(false);
  });

  test('invalid inputs give type_mismatch and nothing is logged', async () => {
    const f = build();
    await expect(f.svc.execute(ctx, call({ inputs: { pin: 5 } }))).rejects.toEqual(code('type_mismatch'));
    expect(f.ledger.rows).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
  });

  test('20k-deep inputs are a clean 422 type_mismatch: nothing sent, nothing logged', async () => {
    const f = build();
    const deep = JSON.parse('{"a":' + '['.repeat(1500) + ']'.repeat(1500) + '}') as Record<string, unknown>;
    let nest: unknown = 'x';
    for (let i = 0; i < 20000; i++) nest = [nest];
    await expect(f.svc.execute(ctx, call({ inputs: { pin: '560001', deep: nest } }))).rejects.toEqual(code('type_mismatch'));
    await expect(f.svc.execute(ctx, call({ inputs: { ...deep, pin: 5 } }))).rejects.toEqual(code('type_mismatch'));
    expect(f.ledger.rows).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
  });

  test('inputs over 32 KB are refused and not logged', async () => {
    const f = build();
    await expect(f.svc.execute(ctx, call({ inputs: { pin: 'x'.repeat(33 * 1024) } }))).rejects.toEqual(code('payload_too_large'));
    expect(f.ledger.rows).toHaveLength(0);
  });

  test('unknown operation is 404 not_found, not logged', async () => {
    const f = build();
    await expect(f.svc.execute(ctx, call({ operation: 'mock.nope' }))).rejects.toEqual(code('not_found'));
    await expect(f.svc.execute(ctx, call({ operation: 'nodot' }))).rejects.toEqual(code('not_found'));
    expect(f.ledger.rows).toHaveLength(0);
  });

  test('path input ".." is refused and logged as blocked', async () => {
    const f = build();
    const r = await f.svc.execute(ctx, call({ inputs: { pin: '..' } }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("A path input can't be . or ..");
    expect(f.sent).toHaveLength(0);
    expect(f.ledger.rows[0].ok).toBe(false);
  });

  test('a stored path starting with // never reaches the transport', async () => {
    const f = build({ op: { path: '//evil.test/x' } });
    const r = await f.svc.execute(ctx, call());
    expect(r.ok).toBe(false);
    expect(f.sent).toHaveLength(0);
    expect(f.ledger.rows[0].ok).toBe(false);
  });

  test('output_schema mismatch gives ok false', async () => {
    const f = build({ op: { outputSchema: obj(['city', 'zip']), outputMapping: { city: '$.city' } } });
    const r = await f.svc.execute(ctx, call());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^Response doesn't match the output schema: zip /);
  });

  test('requireReadOnly with a write operation is bad_request', async () => {
    const f = build({ op: { readOnly: false } });
    await expect(f.svc.execute(ctx, call({ requireReadOnly: true, context: 'pre_call' }))).rejects.toEqual(code('bad_request'));
    expect(f.ledger.rows).toHaveLength(0);
  });

  test('idempotencyKey is sent as Idempotency-Key', async () => {
    const f = build();
    await f.svc.execute(ctx, call({ idempotencyKey: 'job-1:action-2' }));
    expect(f.sent[0].req.headers['Idempotency-Key']).toBe('job-1:action-2');
  });

  test('timeoutMs lowers the connector timeout, never below 100', async () => {
    const f = build();
    await f.svc.execute(ctx, call({ timeoutMs: 5 }));
    await f.svc.execute(ctx, call({ timeoutMs: 2000 }));
    await f.svc.execute(ctx, call({ timeoutMs: 99999 }));
    await f.svc.execute(ctx, call());
    expect(f.sent.map((s) => s.opts.timeoutMs)).toEqual([100, 2000, 5000, 5000]);
  });

  test('INTEGRATIONS_ALLOW_PRIVATE is passed to the transport as allowPrivate', async () => {
    const a = build({ allowPrivate: true });
    await a.svc.execute(ctx, call());
    expect(a.sent[0].opts.allowPrivate).toBe(true);
    const b = build();
    await b.svc.execute(ctx, call());
    expect(b.sent[0].opts.allowPrivate).toBe(false);
  });

  test('blocked, upstream and network failures are logged ok=false with their message', async () => {
    for (const err of [new BlockedRequestError('Blocked: private address'), new UpstreamError('Timed out after 100 ms'), new Error('connect ECONNREFUSED')]) {
      const f = build({ res: err });
      const r = await f.svc.execute(ctx, call());
      expect(r).toMatchObject({ ok: false, status: null, error: err.message });
      expect(f.ledger.rows[0]).toMatchObject({ ok: false, status_code: null, error: err.message });
    }
  });

  test('a denied row is 404 not_found, never logged, never sent', async () => {
    const f = build({ canView: false });
    await expect(f.svc.execute(ctx, call({ rowRef: ROW_REF }))).rejects.toEqual(code('not_found'));
    expect(f.ledger.rows).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
  });

  test('a denied run is 404 not_found, never logged', async () => {
    const f = build({ runAccess: { canRead: async () => false } });
    await expect(f.svc.execute(ctx, call({ runId: '55555555-5555-4555-8555-555555555555' }))).rejects.toEqual(code('not_found'));
    expect(f.ledger.rows).toHaveLength(0);
  });

  test('the rate limiter runs after input validation; its refusal is not logged and nothing is sent', async () => {
    const order: string[] = [];
    const f = build({ limiter: { take: async () => { order.push('limit'); throw new PlatformError('rate_limited', 'Too many'); } } });
    await expect(f.svc.execute(ctx, call())).rejects.toEqual(code('rate_limited'));
    expect(f.ledger.rows).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
    await expect(f.svc.execute(ctx, call({ inputs: { pin: 5 } }))).rejects.toEqual(code('type_mismatch'));
    expect(order).toEqual(['limit']);
  });

  test('a service-identity rate limit on post_action is a RetryLaterError that spends no attempt; other contexts keep rate_limited', async () => {
    const limiter = { take: async () => { throw new PlatformError('rate_limited', 'Too many', { retryAfterSeconds: 7 }); } };
    const f = build({ limiter });
    const err = await f.svc.execute(ctx, call({ context: 'post_action', idempotencyKey: 'job-1:a' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetryLaterError);
    expect(err).toMatchObject({ delaySeconds: 7, countsAsAttempt: false, message: expect.stringContaining('rate_limited') });
    expect(f.ledger.rows).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
    await expect(f.svc.execute(ctx, call({ context: 'form_action' }))).rejects.toEqual(code('rate_limited'));
    await expect(f.svc.execute(ctx, call({ context: 'pre_call' }))).rejects.toEqual(code('rate_limited'));
  });

  test('requireReadOnly (an options call) lets a read-only operation through', async () => {
    const f = build({ op: { readOnly: true } });
    expect((await f.svc.execute(ctx, call({ requireReadOnly: true, context: 'options' }))).ok).toBe(true);
    const w = build({ op: { readOnly: false } });
    await expect(w.svc.execute(ctx, call({ requireReadOnly: true, context: 'options' }))).rejects.toEqual(code('bad_request'));
    expect(w.sent).toHaveLength(0);
  });

  test('test calls return raw; others do not', async () => {
    const f = build();
    const r = await f.svc.execute(ctx, call({ context: 'test', test: true }));
    expect(r.raw).toMatchObject({ url: 'http://api.test/v1/pincode/560001', body: { city: 'Bengaluru' } });
    expect(typeof r.raw?.duration_ms).toBe('number');
  });

  test('ledger output over 64 KB is stored as {truncated, bytes}; the result keeps the full output', async () => {
    const big = 'x'.repeat(70 * 1024);
    const f = build({ res: { status: 200, headers: {}, text: JSON.stringify({ city: big }), url: 'http://api.test/v1/pincode/560001' } });
    const r = await f.svc.execute(ctx, call());
    expect((r.output as { city: string }).city).toHaveLength(big.length);
    expect(f.ledger.rows[0].output).toMatchObject({ truncated: true });
  });

  describe.each([
    ['api_key_header', { header: 'X-Api-Key' }],
    ['api_key_query', { param: 'key' }],
    ['bearer', {}],
    ['basic', { username: 'svc' }],
  ] as const)('[Review Focus 5] secret scrubbing with %s auth', (authType, authConfig) => {
    const conn = { authType, authConfig: authConfig as Record<string, unknown>, hasSecret: true };
    const enc = encodeURIComponent(SECRET);
    const form = new URLSearchParams({ s: SECRET }).toString().slice(2);

    test('the secret never appears in the result, raw or ledger (plain, url-encoded, form-encoded, base64 basic)', async () => {
      const reflect = (req: HttpRequest): HttpResult => ({
        status: 200,
        headers: { 'content-type': 'application/json', location: `http://api.test/?k=${enc}`, [`x-${enc}`.toLowerCase()]: form, 'x-basic': BASIC_B64 },
        text: JSON.stringify({ city: `echo ${req.url} ${JSON.stringify(req.headers)} ${enc} ${form} ${BASIC_B64}`, extra: SECRET }),
        url: req.url,
      });
      const f = build({ connector: conn, secret: SECRET, op: { errorMessage: `bad ${SECRET}` }, res: reflect });
      const r = await f.svc.execute(ctx, call({ context: 'test', test: true, inputs: { pin: SECRET } }));
      // the upstream did get the real secret, where the auth type puts it
      const wire = JSON.stringify(f.sent[0].req);
      expect(wire.includes(authType === 'basic' ? BASIC_B64 : authType === 'api_key_query' ? form : SECRET)).toBe(true);
      expect(r.ok).toBe(true);
      for (const s of [JSON.stringify(r), JSON.stringify(f.ledger.rows[0])]) {
        for (const needle of authType === 'basic' ? [SECRET, enc, form, BASIC_B64] : [SECRET, enc, form]) expect(s.includes(needle)).toBe(false);
      }
      expect(r.raw?.url.includes(SECRET)).toBe(false);
    });

    test('an upstream failure carrying the secret in its message is scrubbed', async () => {
      const f = build({ connector: conn, secret: SECRET, res: new Error(`connect failed for ?key=${enc} ${SECRET} ${form} ${BASIC_B64}`) });
      const r = await f.svc.execute(ctx, call());
      expect(r.ok).toBe(false);
      for (const s of [JSON.stringify(r), JSON.stringify(f.ledger.rows[0])]) {
        for (const needle of authType === 'basic' ? [SECRET, enc, form, BASIC_B64] : [SECRET, enc, form]) expect(s.includes(needle)).toBe(false);
      }
    });
  });
});

describe('[integrations] executor hardening (unit)', () => {
  const nul = 'a\u0000b\ud800c';

  test('NUL and lone surrogates in inputs and the upstream body never reach the ledger row', async () => {
    const rows: LedgerRow[] = [];
    const f = build({
      ledgerError: (r) => rows.push(r),
      op: { outputMapping: { city: '$.city' }, inputs: [{ key: 'pin', label: 'Pin', type: 'string', required: true }], path: '/p' },
      res: { status: 200, headers: {}, text: JSON.stringify({ city: nul }), url: 'http://api.test/v1/p' },
    });
    const r = await f.svc.execute(ctx, call({ inputs: { pin: nul } }));
    expect(r.call_id).toBe('call-1');
    const text = JSON.stringify(f.ledger.rows[0]);
    expect(text).not.toContain('\\u0000');
    expect(/[\u0000]/.test(JSON.stringify(f.ledger.rows[0]).replace(/\\u0000/g, ''))).toBe(false);
    expect(f.ledger.rows[0].inputs).toEqual({ pin: 'ab\ufffdc' });
    expect(f.ledger.rows[0].output).toEqual({ city: 'ab\ufffdc' });
  });

  test('an unknown context is bad_request before anything is sent', async () => {
    const f = build();
    await expect(f.svc.execute(ctx, call({ context: 'nope' as never }))).rejects.toEqual(code('bad_request'));
    expect(f.sent).toHaveLength(0);
  });

  test('a ledger failure is retried once with a minimal row and the upstream result is still returned', async () => {
    const rows: LedgerRow[] = [];
    const f = build({ ledgerFailures: 1, ledgerError: (r) => rows.push(r) });
    const r = await f.svc.execute(ctx, call({ rowRef: ROW_REF }));
    expect(r).toMatchObject({ ok: true, output: { city: 'Bengaluru' } });
    expect(r.call_id).toBe('call-1');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ output: null, inputs: null, operation_id: null, table_id: null, row_id: null, run_id: null, ok: true });
    expect(rows[1].error).toMatch(/full record/);
  });

  test('when the minimal ledger row also fails the result is still returned with an empty call_id', async () => {
    const f = build({ ledgerFailures: 2 });
    const r = await f.svc.execute(ctx, call());
    expect(r).toMatchObject({ ok: true, call_id: '', output: { city: 'Bengaluru' } });
  });

  test.each([NaN, Infinity, -Infinity])('timeoutMs %p is treated as absent', async (bad) => {
    const f = build();
    await f.svc.execute(ctx, call({ timeoutMs: bad }));
    expect(f.sent[0].opts.timeoutMs).toBe(5000);
  });

  test('a 20k-deep upstream body still gives a result and a ledger row', async () => {
    const deep = '['.repeat(20000) + ']'.repeat(20000);
    const f = build({ op: { outputMapping: { v: '$' } }, res: { status: 200, headers: { 'content-type': 'application/json' }, text: deep, url: 'http://api.test/v1/p' } });
    const r = await f.svc.execute(ctx, call({ context: 'test', test: true }));
    expect(f.ledger.rows).toHaveLength(1);
    expect(r.call_id).toBe('call-1');
    expect(JSON.stringify(r.output).length).toBeLessThan(10000);
  });

  test('inputs nested past the depth cap are truncated in the ledger row, which is still written', async () => {
    let v: unknown = 'x';
    for (let i = 0; i < 300; i++) v = [v];
    const anyIn = [{ key: 'pin', label: 'Pin', type: 'any' as const, required: false }];
    const f = build({ secret: SECRET, op: { inputs: anyIn, inputSchema: deriveInputSchema(anyIn), path: '/p' } });
    const r = await f.svc.execute(ctx, call({ inputs: { pin: v } }));
    expect(r.ok).toBe(true);
    expect(f.ledger.rows).toHaveLength(1);
    const text = JSON.stringify(f.ledger.rows[0].inputs);
    expect(text).toContain('[too deep]');
    expect(text).not.toContain(SECRET);
  });

  test('if cleaning throws after the call, the data is dropped, the row is still written and nothing leaks', async () => {
    let armed = false;
    // a hostile inputs object: readable through validation and rendering, throws once the upstream call has been made
    const hostile = new Proxy({ pin: '560001' } as Record<string, unknown>, {
      ownKeys: (t) => { if (armed) throw new RangeError('boom'); return Reflect.ownKeys(t); },
    });
    const f = build({
      secret: SECRET, connector: { authType: 'api_key_header', authConfig: { header: 'X-Key' }, hasSecret: true },
      res: () => { armed = true; return { status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ city: SECRET }), url: 'http://api.test/v1/p' }; },
    });
    const r = await f.svc.execute(ctx, call({ inputs: hostile, context: 'test', test: true }));
    expect(r).toMatchObject({ ok: false, output: null, call_id: 'call-1', error: 'The response could not be processed safely and was dropped' });
    expect(f.ledger.rows).toHaveLength(1);
    expect(f.ledger.rows[0]).toMatchObject({ ok: false, output: null, inputs: null, error: r.error });
    expect(JSON.stringify([r, f.ledger.rows])).not.toContain(SECRET);
    expect(r.raw?.body).toBeNull();
  });

  test('if only raw cleaning throws, the result still returns with a blank raw and the ledger row is intact', async () => {
    // headers whose enumeration throws: read by key for content-type, so only the test-mode raw clean(headers) trips
    const headers = new Proxy({ 'content-type': 'application/json' } as Record<string, string>, {
      ownKeys: () => { throw new RangeError('boom'); },
    });
    const f = build({ res: { status: 200, headers, text: JSON.stringify({ city: 'Bengaluru' }), url: 'http://api.test/v1/p' } });
    const r = await f.svc.execute(ctx, call({ context: 'test', test: true }));
    expect(r).toMatchObject({ ok: true, output: { city: 'Bengaluru' }, call_id: 'call-1' });
    expect(r.raw).toEqual({ url: 'http://api.test/v1', headers: {}, body: null, duration_ms: expect.any(Number) });
    expect(f.ledger.rows).toHaveLength(1);
    expect(f.ledger.rows[0]).toMatchObject({ ok: true });
  });

  describe('scrub gaps', () => {
    const conn = { authType: 'api_key_query' as const, authConfig: { param: 'key' }, hasSecret: true };
    const lower = encodeURIComponent(SECRET).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    const uri = encodeURI(SECRET);
    const jsonSlash = SECRET.replace(/\//g, '\\/');
    const all = [SECRET, encodeURIComponent(SECRET), lower, uri, jsonSlash, new URLSearchParams({ s: SECRET }).toString().slice(2)];
    const clean = (x: unknown) => { const t = JSON.stringify(x).toLowerCase(); for (const n of all) expect(t.includes(n.toLowerCase())).toBe(false); };

    test('lowercase-hex, encodeURI and JSON-escaped forms are scrubbed, also case-insensitively', async () => {
      const f = build({
        connector: conn, secret: SECRET,
        res: { status: 200, headers: { location: `/x?key=${lower}` }, text: JSON.stringify({ city: `${lower} ${uri} ${encodeURIComponent(SECRET).toUpperCase()} ${jsonSlash}` }), url: `http://api.test/v1/pincode/1?key=${lower}` },
      });
      const r = await f.svc.execute(ctx, call({ context: 'test', test: true }));
      clean(r);
      clean(f.ledger.rows[0]);
    });

    test('raw.url and Location text are masked by parameter name even in an unknown encoding', async () => {
      const weird = 'sk_%4cive_other';
      const f = build({
        connector: conn, secret: SECRET,
        res: { status: 200, headers: { location: `http://api.test/?a=1&key=${weird}&b=2` }, text: JSON.stringify({ city: `see ?key=${weird}&z=1` }), url: `http://api.test/v1/p?key=${weird}` },
      });
      const r = await f.svc.execute(ctx, call({ context: 'test', test: true }));
      expect(JSON.stringify(r)).not.toContain(weird);
      expect(r.raw?.url).toBe('http://api.test/v1/p?key=•••');
      expect(r.raw?.headers.location).toBe('http://api.test/?a=1&key=•••&b=2');
    });

    test('a secret in error_message or in an output-schema error is scrubbed when ok=false', async () => {
      const a = build({ connector: conn, secret: SECRET, op: { successCondition: { '==': [{ var: 'status' }, 404] }, errorMessage: `bad ${SECRET} ${lower}` } });
      const ra = await a.svc.execute(ctx, call());
      expect(ra.ok).toBe(false);
      clean(ra);
      clean(a.ledger.rows[0]);
      const b = build({
        connector: conn, secret: SECRET,
        op: { outputMapping: {}, outputSchema: { ...obj([]), additionalProperties: false } as TypeSchema },
        res: { status: 200, headers: {}, text: JSON.stringify({ [SECRET]: 1, [lower]: 2 }), url: 'http://api.test/v1/p' },
      });
      const rb = await b.svc.execute(ctx, call());
      expect(rb.ok).toBe(false);
      expect(rb.error).toMatch(/output schema/);
      clean(rb);
      clean(b.ledger.rows[0]);
    });

    test('a redirect-refusal message carrying the secret in upstream host text is scrubbed', async () => {
      const f = build({ connector: conn, secret: SECRET, res: new BlockedRequestError(`Redirect to another host (${lower}.evil.test) refused`) });
      const r = await f.svc.execute(ctx, call());
      clean(r);
    });
  });

  describe('findRecentCall guards', () => {
    const q = { operation: 'mock.pincode', inputs: {}, actorId: ctx.actor.userId, maxAgeMinutes: 5 };
    const fixture = () => {
      const findRecent = jest.fn().mockResolvedValue({ id: 'x' });
      const svc = new IntegrationsService({} as never, {} as never, {} as never, {} as never, { findRecent } as never, {} as never, {} as never, {} as never, {} as never);
      return { svc, findRecent };
    };
    test('a user actor may only look up its own calls', async () => {
      const { svc, findRecent } = fixture();
      expect(await svc.findRecentCall(ctx, { ...q, actorId: 'someone-else' })).toBeNull();
      expect(await svc.findRecentCall(ctx, { ...q, actorId: null })).toBeNull();
      expect(findRecent).not.toHaveBeenCalled();
      expect(await svc.findRecentCall(ctx, q)).toEqual({ id: 'x' });
    });
    test('a service actor may only look up null-actor calls', async () => {
      const { svc, findRecent } = fixture();
      const wf = { ...ctx, actor: { kind: 'workflow' as const, userId: null, roles: [], attributes: {} } };
      expect(await svc.findRecentCall(wf, { ...q, actorId: ctx.actor.userId })).toBeNull();
      expect(findRecent).not.toHaveBeenCalled();
      await svc.findRecentCall(wf, { ...q, actorId: null });
      expect(findRecent).toHaveBeenCalledTimes(1);
    });
  });
});

describe('[integrations] scrub walks are depth limited', () => {
  test('makeScrubber and sanitizeForLedger replace over-deep values', () => {
    let v: unknown = 'x';
    for (let i = 0; i < 20000; i++) v = [v];
    const out = JSON.stringify(makeScrubber('secret-value', {})(v));
    expect(out).toContain('[too deep]');
    expect(JSON.stringify(sanitizeForLedger(v))).toContain('[too deep]');
  });
});

describe('[integrations] oauth2_client_credentials auth (unit, fake transport)', () => {
  const TOKEN_URL = 'http://auth.test/oauth/token';
  const CLIENT_SECRET = 'cs_live_Zx9+q/w e!';
  const conn = { authType: 'oauth2_client_credentials' as const, authConfig: { tokenUrl: TOKEN_URL, clientId: 'cid-1', scope: 'read' }, hasSecret: true };
  const ok = (text: string, url = 'http://api.test/v1/pincode/560001'): HttpResult => ({ status: 200, headers: { 'content-type': 'application/json' }, text, url });
  /** Answers the token endpoint with tok-1, tok-2, ... and the data endpoint with `data`. */
  const fixture = (data: (req: HttpRequest) => HttpResult | Error = () => ok(JSON.stringify({ city: 'Bengaluru' })), over: Parameters<typeof build>[0] = {}) => {
    let issued = 0;
    return build({
      connector: conn,
      secret: CLIENT_SECRET,
      ...over,
      res: (req) => (req.url === TOKEN_URL ? ok(JSON.stringify({ access_token: `tok-${++issued}-abcdef`, expires_in: 3600 }), TOKEN_URL) : data(req)),
    });
  };
  const tokenReqs = (f: Fixture) => f.sent.filter((s) => s.req.url === TOKEN_URL);
  const dataReqs = (f: Fixture) => f.sent.filter((s) => s.req.url !== TOKEN_URL);

  test('exchanges the client secret for a token and sends it as a bearer', async () => {
    const f = fixture();
    const r = await f.svc.execute(ctx, call());
    expect(r.ok).toBe(true);
    expect(tokenReqs(f)).toHaveLength(1);
    const t = tokenReqs(f)[0].req;
    expect(t.method).toBe('POST');
    expect(t.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(t.body as string))).toEqual({ grant_type: 'client_credentials', client_id: 'cid-1', client_secret: CLIENT_SECRET, scope: 'read' });
    expect(dataReqs(f)).toHaveLength(1);
    expect(dataReqs(f)[0].req.headers.Authorization).toBe('Bearer tok-1-abcdef');
    expect(dataReqs(f)[0].req.url).toBe('http://api.test/v1/pincode/560001');
  });

  describe('a client id linked to a named secret', () => {
    const CLIENT_ID = 'cashfree-id-Q7k2m9';
    const linked = { ...conn, authConfig: { tokenUrl: TOKEN_URL, clientId: { secret: 'PAY_CLIENT_ID' }, scope: 'read' } };

    test('is resolved at the call and sent as client_id, next to the client secret', async () => {
      const f = fixture(undefined, { connector: linked, named: { PAY_CLIENT_ID: CLIENT_ID } });
      expect((await f.svc.execute(ctx, call())).ok).toBe(true);
      expect(Object.fromEntries(new URLSearchParams(tokenReqs(f)[0]!.req.body as string))).toEqual({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: 'read' });
    });

    test('a name that is not set blocks the call: nothing is sent, and the message names no value', async () => {
      const f = fixture(undefined, { connector: linked, named: {} });
      const r = await f.svc.execute(ctx, call());
      expect(r.ok).toBe(false);
      expect(f.sent).toHaveLength(0);
    });

    test('the resolved value does not reach the result or the ledger, even when the upstream echoes it', async () => {
      const f = fixture((req) => ok(JSON.stringify({ city: `echo ${CLIENT_ID}` }), req.url), { connector: linked, named: { PAY_CLIENT_ID: CLIENT_ID } });
      const r = await f.svc.execute(ctx, call({ context: 'test', test: true }));
      expect(JSON.stringify(r) + JSON.stringify(f.ledger.rows[0])).not.toContain(CLIENT_ID);
    });

    test('a client id written as text is sent as it is and never looked up', async () => {
      const f = fixture(undefined, { named: { PAY_CLIENT_ID: CLIENT_ID } });
      await f.svc.execute(ctx, call());
      expect(new URLSearchParams(tokenReqs(f)[0]!.req.body as string).get('client_id')).toBe('cid-1');
    });
  });

  test('the token is cached across calls; a 401 drops it so the next call fetches a new one', async () => {
    let status = 200;
    const f = fixture((req) => ({ ...ok(JSON.stringify({ city: 'x' }), req.url), status }));
    await f.svc.execute(ctx, call());
    await f.svc.execute(ctx, call());
    expect(tokenReqs(f)).toHaveLength(1);
    status = 401;
    await f.svc.execute(ctx, call());
    status = 200;
    await f.svc.execute(ctx, call());
    expect(tokenReqs(f)).toHaveLength(2);
    expect(dataReqs(f).at(-1)!.req.headers.Authorization).toBe('Bearer tok-2-abcdef');
  });

  test('neither the client secret nor the token reaches the result or the ledger, even when the upstream echoes them', async () => {
    const f = fixture((req) => ok(JSON.stringify({ city: `echo ${JSON.stringify(req.headers)} ${CLIENT_SECRET} tok-1-abcdef`, extra: 'tok-1-abcdef' }), req.url));
    const r = await f.svc.execute(ctx, call({ context: 'test', test: true }));
    for (const s of [JSON.stringify(r), JSON.stringify(f.ledger.rows[0])]) {
      for (const needle of [CLIENT_SECRET, encodeURIComponent(CLIENT_SECRET), 'tok-1-abcdef']) expect(s.includes(needle)).toBe(false);
    }
  });

  test('a failing token endpoint is an error outcome and the data request is never sent', async () => {
    const f = build({ connector: conn, secret: CLIENT_SECRET, res: (req) => (req.url === TOKEN_URL ? { status: 400, headers: {}, text: JSON.stringify({ error: `bad ${CLIENT_SECRET}` }), url: TOKEN_URL } : ok('{}')) });
    const r = await f.svc.execute(ctx, call());
    expect(r.ok).toBe(false);
    expect(dataReqs(f)).toHaveLength(0);
    expect(JSON.stringify(r) + JSON.stringify(f.ledger.rows[0])).not.toContain(CLIENT_SECRET);
  });

  test('a token answer without an access_token is an error outcome', async () => {
    const f = build({ connector: conn, secret: CLIENT_SECRET, res: (req) => (req.url === TOKEN_URL ? ok('{"token_type":"bearer"}', TOKEN_URL) : ok('{}')) });
    const r = await f.svc.execute(ctx, call());
    expect(r.ok).toBe(false);
    expect(dataReqs(f)).toHaveLength(0);
  });

  test('a connector without tokenUrl or clientId is a blocked render error: nothing is sent', async () => {
    for (const authConfig of [{ clientId: 'cid-1' }, { tokenUrl: TOKEN_URL }]) {
      const f = fixture(undefined, { connector: { ...conn, authConfig } });
      const r = await f.svc.execute(ctx, call());
      expect(r.ok).toBe(false);
      expect(f.sent).toHaveLength(0);
    }
  });

  test('the token request goes through the guarded transport with the call timeout', async () => {
    const f = fixture();
    await f.svc.execute(ctx, call());
    expect(tokenReqs(f)[0].opts).toMatchObject({ timeoutMs: 5000, maxRedirects: 0, allowPrivate: false });
  });

  test('an abort while the token is being fetched never sends the data request (sent:false, aborted:true)', async () => {
    const ac = new AbortController();
    const f = build({ connector: conn, secret: CLIENT_SECRET, res: (req) => (req.url === TOKEN_URL ? (ac.abort(), ok(JSON.stringify({ access_token: 'tok-1-abcdef', expires_in: 3600 }), TOKEN_URL)) : ok('{}')) });
    const prepared = await f.svc.prepareCall({} as never, ctx, call());
    const out = await f.svc.performCall(prepared, { signal: ac.signal });
    await new Promise((r) => setImmediate(r)); // let the dropped exchange run to its end
    expect(out).toMatchObject({ kind: 'error', sent: false, aborted: true });
    expect(dataReqs(f)).toHaveLength(0);
  });

  test('a blocked token endpoint (SSRF guard) stays blocked, not a plain error', async () => {
    const f = build({ connector: conn, secret: CLIENT_SECRET, res: (req) => (req.url === TOKEN_URL ? new BlockedRequestError('private address') : ok('{}')) });
    const r = await f.svc.execute(ctx, call());
    expect(r.ok).toBe(false);
    const prepared = await f.svc.prepareCall({} as never, ctx, call());
    expect(await f.svc.performCall(prepared)).toMatchObject({ kind: 'error', blocked: true, sent: false });
    expect(dataReqs(f)).toHaveLength(0);
  });

  test('the data request gets only the time left after the token fetch', async () => {
    let t = 1_000_000;
    const now = jest.spyOn(Date, 'now').mockImplementation(() => t);
    try {
      const f = build({ connector: conn, secret: CLIENT_SECRET, res: (req) => (req.url === TOKEN_URL ? ((t += 3000), ok(JSON.stringify({ access_token: 'tok-1-abcdef' }), TOKEN_URL)) : ok('{}')) });
      await f.svc.execute(ctx, call());
      expect(tokenReqs(f)[0].opts.timeoutMs).toBe(5000);
      expect(dataReqs(f)[0].opts.timeoutMs).toBe(2000);
    } finally {
      now.mockRestore();
    }
  });
});
