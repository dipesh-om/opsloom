import { inspect } from 'node:util';
import type { ConnectorDTO, IntegrationOperation } from '@wb/types';
import type { HttpRequest, HttpResult } from '../../common/http/transport';
import { BlockedRequestError } from '../../common/http/ssrf';
import type { TenantContext } from '../../common/request-context';
import { IntegrationsService, type ExecuteCall } from './integrations.service';
import type { LedgerRow } from './ledger.service';
import { deriveInputSchema } from './operation-schema';

// Track O Task 16a (Rev 7 H1): prepareCall / performCall / finishCall and `execute` as their composition.

const SECRET = 'sk_live_Zx9+q/w e!';
const WS = '11111111-1111-4111-8111-111111111111';
const ROW_REF = { tableId: '22222222-2222-4222-8222-222222222222', rowId: '33333333-3333-4333-8333-333333333333' };
const USER = '44444444-4444-4444-8444-444444444444';
const ctx: TenantContext = { workspaceId: WS, requestId: 'req-1', actor: { kind: 'user', userId: USER, roles: [], attributes: {} } };
const svcCtx: TenantContext = { workspaceId: WS, requestId: 'req-2', actor: { kind: 'workflow', userId: null, roles: [], attributes: {} } };

const connector = (over: Partial<ConnectorDTO> = {}): ConnectorDTO => ({
  id: 'c1', key: 'mock', name: 'Mock', description: null, baseUrl: 'http://api.test/v1', authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 5000, hasSecret: false, enabled: true, ...over,
});
const inputs = [{ key: 'pin', label: 'Pin', type: 'string' as const, required: true }];
const operation = (over: Partial<IntegrationOperation> = {}): IntegrationOperation => ({
  id: 'o1', connectorId: 'c1', key: 'pincode', name: 'Pincode', description: null, method: 'POST', path: '/pincode', query: {}, headers: {}, body: { pin: '{{inputs.pin}}' },
  inputs, inputSchema: deriveInputSchema(inputs), outputMapping: { city: '$.city' }, outputSchema: null, successCondition: null, errorMessage: null, readOnly: false, idempotent: false, ...over,
});

/** A fake DbService: counts open transactions, and a transaction's ledger rows only survive a commit. */
class FakeTx {
  pending: LedgerRow[] = [];
}
class FakeDb {
  openTransactions = 0;
  committed: LedgerRow[] = [];
  used: string[] = [];
  /** While true, any use of the database fails (performCall must not touch it). */
  locked = false;
  /** The next N transactions after the first fail at commit (their writes are discarded). */
  failCommits = 0;
  runs = 0;
  async #run<T>(kind: string, fn: (tx: FakeTx) => Promise<T>): Promise<T> {
    if (this.locked) throw new Error('database used while locked');
    this.used.push(kind);
    this.openTransactions++;
    const tx = new FakeTx();
    try {
      const r = await fn(tx);
      if (this.runs++ > 0 && this.failCommits > 0) {
        this.failCommits--;
        throw new Error('commit failed');
      }
      this.committed.push(...tx.pending);
      return r;
    } finally {
      this.openTransactions--;
    }
  }
  withTenant = <T>(_c: unknown, fn: (tx: FakeTx) => Promise<T>) => this.#run('tenant', fn);
  withWorker = <T>(_ws: string, _req: string, fn: (tx: FakeTx) => Promise<T>) => this.#run('worker', fn);
}

interface Fixture {
  svc: IntegrationsService;
  db: FakeDb;
  sent: HttpRequest[];
  hooks: { onRequest: (req: HttpRequest) => void };
  spies: { findOperationByRef: jest.Mock; secretValue: jest.Mock };
}

function build(
  opts: { op?: Partial<IntegrationOperation>; connector?: Partial<ConnectorDTO>; secret?: string | null; res?: HttpResult | Error | ((req: HttpRequest) => HttpResult | Error) } = {},
): Fixture {
  const db = new FakeDb();
  const sent: HttpRequest[] = [];
  const hooks = { onRequest: (_req: HttpRequest): void => undefined };
  const c = connector(opts.connector);
  const op = operation(opts.op);
  const res = opts.res ?? { status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ city: 'Bengaluru' }), url: 'http://api.test/v1/pincode' };
  const findOperationByRef = jest.fn(async (_tx: unknown, _ws: string, ref: string) => (ref === 'mock.pincode' ? { connector: c, operation: op } : undefined));
  const secretValue = jest.fn(async () => opts.secret ?? null);
  const svc = new IntegrationsService(
    db as never,
    { canView: async () => true } as never,
    { findOperationByRef, isPackConnector: async () => false } as never,
    { value: secretValue } as never,
    {
      log: async (_cx: TenantContext, row: LedgerRow, tx?: FakeTx) => {
        if (db.locked) throw new Error('database used while locked');
        if (tx) tx.pending.push(row);
        else db.committed.push(row);
        return row.id ?? 'call-x';
      },
    } as never,
    { INTEGRATIONS_ALLOW_PRIVATE: false } as never,
    { canRead: async () => true },
    { take: async () => undefined } as never,
    (async (req: HttpRequest) => {
      hooks.onRequest(req);
      sent.push(req);
      const r = typeof res === 'function' ? res(req) : res;
      if (r instanceof Error) throw r;
      return r;
    }) as never,
  );
  return { svc, db, sent, hooks, spies: { findOperationByRef, secretValue } };
}

const code = (c: string) => expect.objectContaining({ code: c });
const call = (over: Partial<ExecuteCall> = {}): ExecuteCall => ({ operation: 'mock.pincode', inputs: { pin: '560001' }, context: 'form_action', ...over });
const POST_ACTION = (over: Partial<ExecuteCall> = {}): ExecuteCall => call({ context: 'post_action', idempotencyKey: 'job-1', ...over });
const tx = () => new FakeTx() as never;

describe('[integrations] three-phase executor (unit, fake transport and database)', () => {
  test('no transaction is open while performCall runs (execute path, user and service identity)', async () => {
    for (const c of [ctx, svcCtx]) {
      const f = build();
      const seen: number[] = [];
      f.hooks.onRequest = () => seen.push(f.db.openTransactions);
      await f.svc.execute(c, call());
      expect(seen).toEqual([0]);
    }
  });

  test('execute is three transactions: withTenant for users, withWorker for service identities', async () => {
    const u = build();
    await u.svc.execute(ctx, call());
    expect(u.db.used).toEqual(['tenant', 'tenant']);
    const s = build();
    await s.svc.execute(svcCtx, call());
    expect(s.db.used).toEqual(['worker', 'worker']);
  });

  test('performCall never touches the database', async () => {
    const f = build();
    const prepared = await f.svc.prepareCall(tx(), ctx, call());
    f.db.locked = true;
    const outcome = await f.svc.performCall(prepared);
    expect(outcome.kind).toBe('response');
    expect(f.sent).toHaveLength(1);
  });

  test('post_action without an idempotencyKey is bad_request, before anything is read', async () => {
    const f = build();
    await expect(f.svc.prepareCall(tx(), ctx, { operation: 'erp.post', inputs: {}, context: 'post_action' })).rejects.toEqual(code('bad_request'));
    await expect(f.svc.prepareCall(tx(), ctx, { operation: 'erp.post', inputs: {}, context: 'post_action' })).rejects.toThrow('post_action calls need an idempotencyKey');
    await expect(f.svc.prepareCall(tx(), ctx, call({ context: 'post_action' }))).rejects.toEqual(code('bad_request'));
    expect(f.spies.findOperationByRef).not.toHaveBeenCalled();
    expect(f.spies.secretValue).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(0);
  });

  test('the same Idempotency-Key on every attempt and redelivery', async () => {
    const f = build({ res: { status: 503, headers: {}, text: '', url: 'http://api.test/v1/pincode' } });
    const p1 = await f.svc.prepareCall(tx(), ctx, POST_ACTION());
    await f.svc.performCall(p1); // attempt 1 (fails upstream)
    const p2 = await f.svc.prepareCall(tx(), ctx, POST_ACTION());
    await f.svc.performCall(p2); // attempt 2
    await f.svc.performCall(p2); // a redelivery re-send
    expect(f.sent.map((r) => r.headers['Idempotency-Key'])).toEqual(['job-1', 'job-1', 'job-1']);
  });

  test('requestHash is stable for the same inputs, changes with inputs, never contains the secret', async () => {
    const f = build({ connector: { hasSecret: true, authType: 'bearer' }, secret: SECRET });
    const a = await f.svc.prepareCall(tx(), ctx, POST_ACTION());
    const b = await f.svc.prepareCall(tx(), ctx, POST_ACTION({ idempotencyKey: 'job-2' }));
    const c = await f.svc.prepareCall(tx(), ctx, POST_ACTION({ inputs: { pin: '560002' } }));
    expect(a.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.requestHash).toBe(a.requestHash);
    expect(c.requestHash).not.toBe(a.requestHash);
    expect(a.requestHash).not.toContain(SECRET);
    // a rotated secret does not change the hash (the secret is not an input of it)
    const g = build({ connector: { hasSecret: true, authType: 'bearer' }, secret: `${SECRET}-rotated` });
    expect((await g.svc.prepareCall(tx(), ctx, POST_ACTION())).requestHash).toBe(a.requestHash);
  });

  test('the secret lives in memory only: JSON, inspect and own enumerable keys never carry it', async () => {
    const f = build({ connector: { hasSecret: true, authType: 'bearer' }, secret: SECRET });
    const p = await f.svc.prepareCall(tx(), ctx, POST_ACTION());
    expect(p.request?.headers.Authorization).toContain(SECRET); // the request itself does carry it (perform sends it)
    expect(JSON.stringify(p)).not.toContain(SECRET);
    expect(JSON.stringify({ job: p })).not.toContain(SECRET);
    expect(JSON.stringify(structuredClone({ ...p }))).not.toContain(SECRET);
    expect(inspect(p, { depth: 10, showHidden: false })).not.toContain(SECRET);
    expect(Object.keys(p)).not.toContain('request');
    expect(Object.keys(p)).not.toContain('needles');
    // encoded forms (needles) are not serialised either
    expect(JSON.stringify(p)).not.toContain(encodeURIComponent(SECRET));
    // and the ledger never gets it
    const out = await f.svc.performCall(p);
    await f.db.withTenant(ctx, (t) => f.svc.finishCall(t as never, ctx, p, out));
    expect(JSON.stringify(f.db.committed)).not.toContain(SECRET);
  });

  test('prepared.idempotent mirrors the operation; readOnly implies idempotent', async () => {
    expect((await build({ op: { idempotent: false, readOnly: false } }).svc.prepareCall(tx(), ctx, call())).idempotent).toBe(false);
    expect((await build({ op: { idempotent: true, readOnly: false } }).svc.prepareCall(tx(), ctx, call())).idempotent).toBe(true);
    expect((await build({ op: { idempotent: false, readOnly: true } }).svc.prepareCall(tx(), ctx, call())).idempotent).toBe(true);
  });

  test('PreparedCall carries its identity: a uuidv7 callId that becomes the ledger row id, keys, context, actor', async () => {
    const f = build();
    const p = await f.svc.prepareCall(tx(), ctx, POST_ACTION({ rowRef: ROW_REF, runId: undefined }));
    expect(p).toMatchObject({ operationId: 'o1', connectorKey: 'mock', operationKey: 'pincode', context: 'post_action', idempotencyKey: 'job-1', actorId: USER, rowRef: ROW_REF, probe: false, timeoutMs: 5000 });
    expect(p.callId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const svcPrepared = await f.svc.prepareCall(tx(), svcCtx, POST_ACTION());
    expect(svcPrepared.actorId).toBeNull();
    const out = await f.svc.performCall(p);
    const r = await f.db.withTenant(ctx, (t) => f.svc.finishCall(t as never, ctx, p, out));
    expect('call_id' in r && r.call_id).toBe(p.callId);
    expect(f.db.committed[0]).toMatchObject({ id: p.callId });
  });

  test('finishCall writes the ledger row in the given transaction (rolled back with it)', async () => {
    const f = build();
    const p = await f.svc.prepareCall(tx(), ctx, call());
    const out = await f.svc.performCall(p);
    await expect(
      f.db.withTenant(ctx, async (t) => {
        await f.svc.finishCall(t as never, ctx, p, out);
        expect((t as unknown as FakeTx).pending).toHaveLength(1);
        throw new Error('caller rolls back');
      }),
    ).rejects.toThrow('caller rolls back');
    expect(f.db.committed).toHaveLength(0);
    await f.db.withTenant(ctx, (t) => f.svc.finishCall(t as never, ctx, p, out));
    expect(f.db.committed).toHaveLength(1);
  });

  test('Retry-After from a 429/503 lands in outcome.retryAfterSeconds; absent is null', async () => {
    const f = build({ res: { status: 429, headers: { 'Retry-After': '120' }, text: '', url: 'http://api.test/v1/pincode' } });
    const p = await f.svc.prepareCall(tx(), ctx, POST_ACTION());
    expect(await f.svc.performCall(p)).toMatchObject({ kind: 'response', retryAfterSeconds: 120 });
    const g = build({ res: { status: 503, headers: {}, text: '', url: 'http://api.test/v1/pincode' } });
    expect(await g.svc.performCall(await g.svc.prepareCall(tx(), ctx, POST_ACTION()))).toMatchObject({ kind: 'response', retryAfterSeconds: null });
  });

  test('a transport failure is an error outcome, a blocked render never reaches the transport', async () => {
    const f = build({ res: new Error('socket hang up') });
    const out = await f.svc.performCall(await f.svc.prepareCall(tx(), ctx, call()));
    expect(out).toMatchObject({ kind: 'error', error: 'socket hang up', blocked: false, retryAfterSeconds: null });
    const h = build({ op: { method: 'GET', body: null, path: '/pincode/{{inputs.pin}}' } });
    const blocked = await h.svc.prepareCall(tx(), ctx, call({ inputs: { pin: '..' } }));
    expect(blocked.request).toBeNull();
    const o = await h.svc.performCall(blocked);
    expect(o).toMatchObject({ kind: 'error', blocked: true });
    expect(h.sent).toHaveLength(0);
  });

  test('an aborted signal settles performCall with an error outcome', async () => {
    const f = build({ res: ((): never => new Promise(() => undefined) as never) as never });
    const p = await f.svc.prepareCall(tx(), ctx, call());
    const ac = new AbortController();
    const pending = f.svc.performCall(p, { signal: ac.signal });
    ac.abort(new Error('perform_timeout'));
    expect(await pending).toMatchObject({ kind: 'error', blocked: false });
  });

  test('finishCall twice for one prepared call is idempotent: a unique violation on the id returns the same call_id', async () => {
    const f = build();
    const real = (f.svc as unknown as { ledger: { log: (...a: unknown[]) => Promise<string> } }).ledger;
    real.log = async () => {
      throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'integration_calls_pkey' });
    };
    const p = await f.svc.prepareCall(tx(), ctx, call());
    const r = await f.db.withTenant(ctx, async (t) => f.svc.finishCall(t as never, ctx, p, await f.svc.performCall(p)));
    expect((r as { call_id: string }).call_id).toBe(p.callId);
  });

  test('a unique violation on another constraint is not "already recorded": the normal failure path (call_id empty)', async () => {
    const f = build();
    const real = (f.svc as unknown as { ledger: { log: (...a: unknown[]) => Promise<string> } }).ledger;
    real.log = async () => {
      throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'some_other_key' });
    };
    const p = await f.svc.prepareCall(tx(), ctx, call());
    const r = await f.db.withTenant(ctx, async (t) => f.svc.finishCall(t as never, ctx, p, await f.svc.performCall(p)));
    expect(r).toMatchObject({ call_id: '', ok: true });
  });

  test('a failed ledger insert inside the caller transaction uses the minimal-row retry and still answers', async () => {
    const f = build();
    let n = 0;
    const real = (f.svc as unknown as { ledger: { log: (...a: unknown[]) => Promise<string> } }).ledger;
    const log = real.log.bind(real);
    real.log = async (...a: unknown[]) => {
      if (n++ === 0) throw new Error('ledger down');
      return log(...a);
    };
    const p = await f.svc.prepareCall(tx(), ctx, call({ rowRef: ROW_REF }));
    const r = await f.db.withTenant(ctx, async (t) => f.svc.finishCall(t as never, ctx, p, await f.svc.performCall(p)));
    expect(r).toMatchObject({ ok: true, output: { city: 'Bengaluru' } });
    expect(f.db.committed).toHaveLength(1);
    expect(f.db.committed[0]).toMatchObject({ operation_id: null, table_id: null, inputs: null, output: null });
  });
  test('a cloned PreparedCall (request lost, no renderError) is a programmer error in performCall and finishCall, not a blocked call', async () => {
    const f = build();
    const p = await f.svc.prepareCall(tx(), ctx, call());
    const clone = { ...p } as typeof p;
    expect(clone.request).toBeUndefined();
    await expect(f.svc.performCall(clone)).rejects.toThrow(/PreparedCall/);
    await expect(f.db.withTenant(ctx, (t) => f.svc.finishCall(t as never, ctx, clone, { kind: 'error', error: 'x', blocked: true, sent: false, retryAfterSeconds: null, durationMs: 0 }))).rejects.toThrow(/PreparedCall/);
    expect(f.sent).toHaveLength(0);
    expect(f.db.committed).toHaveLength(0);
  });

  test('execute forwards call.signal to the transport: an already-aborted signal never reaches it (sent:false); without a signal performCall gets {}', async () => {
    const f = build();
    const ac = new AbortController();
    ac.abort(new Error('perform_timeout'));
    const abortedPerform = jest.spyOn(f.svc, 'performCall');
    const r = await f.svc.execute(ctx, call({ signal: ac.signal }));
    expect(r.ok).toBe(false);
    expect(await abortedPerform.mock.results[0]!.value).toMatchObject({ kind: 'error', sent: false });
    expect(f.sent).toHaveLength(0);

    const g = build();
    const perform = jest.spyOn(g.svc, 'performCall');
    await g.svc.execute(ctx, call());
    expect(perform).toHaveBeenCalledTimes(1);
    expect(perform.mock.calls[0]![1]).toEqual({});
    expect(g.sent).toHaveLength(1);

    const h = build();
    const spy = jest.spyOn(h.svc, 'performCall');
    const live = new AbortController();
    await h.svc.execute(ctx, call({ signal: live.signal }));
    expect(spy.mock.calls[0]![1]).toEqual({ signal: live.signal });
  });

  test('execute: a finish transaction that fails once is retried, one ledger row; failing twice answers with call_id empty', async () => {
    const once = build();
    once.db.failCommits = 1;
    const r1 = await once.svc.execute(ctx, call());
    expect(r1).toMatchObject({ ok: true, output: { city: 'Bengaluru' } });
    expect(r1.call_id).not.toBe('');
    expect(once.db.committed).toHaveLength(1);
    expect(once.sent).toHaveLength(1);

    const twice = build();
    twice.db.failCommits = 2;
    const r2 = await twice.svc.execute(ctx, call());
    expect(r2).toMatchObject({ ok: true, call_id: '', output: { city: 'Bengaluru' } });
    expect(twice.db.committed).toHaveLength(0);
    expect(twice.sent).toHaveLength(1);
  });

  test('execute: a response that cannot be processed (assemble throws deterministically) is not retried and never 500s', async () => {
    const hostile = { status: 200, text: '{}', url: 'http://api.test/v1/pincode', headers: new Proxy({}, { get: () => { throw new RangeError('Maximum call stack size exceeded'); } }) } as unknown as HttpResult;
    const f = build({ res: hostile });
    const r = await f.svc.execute(ctx, call());
    expect(r).toMatchObject({ ok: false, output: null });
    expect(r.error).toBe('The response could not be processed safely and was dropped');
    expect(f.db.used).toEqual(['tenant', 'tenant']); // prepare + ONE finish: no retry of a deterministic failure
    expect(f.db.committed).toHaveLength(1); // the fact of the call is still recorded, minimal
    expect(f.db.committed[0]).toMatchObject({ ok: false, output: null, inputs: null });
    expect(r.call_id).toBe(f.db.committed[0].id);
  });
});

// Track O Task 16c (Rev 7b F2): finishCall's directives and `sent` on error outcomes.
import type { FinishRetry } from '../jobs/finish-retry';
const resp = (status: number, headers: Record<string, string> = {}, text = '{}'): HttpResult => ({ status, headers: { 'content-type': 'application/json', ...headers }, text, url: 'http://api.test/v1/pincode' });
const sock = (c: string, message = `socket ${c}`): Error => Object.assign(new Error(message), { code: c });
const finish = async (f: Fixture, c: ExecuteCall, cx: TenantContext = ctx) => {
  const t = new FakeTx();
  const p = await f.svc.prepareCall(t as never, cx, c);
  const outcome = await f.svc.performCall(p);
  return { p, outcome, t, r: await f.svc.finishCall(t as never, cx, p, outcome) };
};
const asRetry = (r: unknown): FinishRetry => {
  expect(r).toEqual({ retryInSeconds: expect.any(Number) });
  return r as FinishRetry;
};

describe('[integrations] finishCall directives (Rev 7b F2)', () => {
  test('503 with Retry-After 30 on a post_action -> FinishRetry with retryInSeconds >= 30; the ledger row is in the tx', async () => {
    const f = build({ res: resp(503, { 'retry-after': '30' }) });
    const { t, r } = await finish(f, POST_ACTION());
    expect(asRetry(r).retryInSeconds).toBeGreaterThanOrEqual(30);
    expect(t.pending).toHaveLength(1);
    expect(t.pending[0]).toMatchObject({ ok: false, status_code: 503, context: 'post_action' });
  });

  test('429 -> FinishRetry (no Retry-After: a non-negative delay)', async () => {
    const f = build({ res: resp(429) });
    expect(asRetry((await finish(f, POST_ACTION())).r).retryInSeconds).toBeGreaterThanOrEqual(0);
  });

  test('the attempt number feeds the backoff: with the jitter pinned high, attempt 1 waits < 10 s and attempt 4 waits > 70 s', async () => {
    const rand = jest.spyOn(Math, 'random').mockReturnValue(0.999);
    try {
      const one = asRetry((await finish(build({ res: resp(503) }), POST_ACTION({ attempt: 1 }))).r).retryInSeconds;
      const four = asRetry((await finish(build({ res: resp(503) }), POST_ACTION({ attempt: 4 }))).r).retryInSeconds;
      expect(one).toBeLessThanOrEqual(9); // floor(0.999 * 5 * 2^1)
      expect(four).toBeGreaterThanOrEqual(70); // floor(0.999 * 5 * 2^4) = 79
      const withHeader = asRetry((await finish(build({ res: resp(503, { 'retry-after': '500' }) }), POST_ACTION({ attempt: 4 }))).r).retryInSeconds;
      expect(withHeader).toBe(500);
    } finally {
      rand.mockRestore();
    }
  });

  test('connection refused (never sent), non-idempotent op -> FinishRetry', async () => {
    const f = build({ res: sock('ECONNREFUSED'), op: { idempotent: false } });
    const { outcome, r } = await finish(f, POST_ACTION());
    expect(outcome).toMatchObject({ kind: 'error', sent: false });
    asRetry(r);
  });

  test('timeout after send, non-idempotent op -> ExecuteResult {ok: false, responseClass: unknown}', async () => {
    const f = build({ res: sock('ETIMEDOUT', 'Timed out after 5000 ms'), op: { idempotent: false } });
    const { outcome, r } = await finish(f, POST_ACTION());
    expect(outcome).toMatchObject({ kind: 'error', sent: true });
    expect(r).toMatchObject({ ok: false, responseClass: 'unknown' });
    expect('retryInSeconds' in (r as object)).toBe(false);
  });

  test('timeout after send, idempotent op -> FinishRetry', async () => {
    const f = build({ res: sock('ETIMEDOUT'), op: { idempotent: true } });
    asRetry((await finish(f, POST_ACTION())).r);
  });

  test('HTTP 500: unknown -> idempotent FinishRetry, non-idempotent ExecuteResult unknown', async () => {
    asRetry((await finish(build({ res: resp(500), op: { idempotent: true } }), POST_ACTION())).r);
    expect((await finish(build({ res: resp(500), op: { idempotent: false } }), POST_ACTION())).r).toMatchObject({ ok: false, responseClass: 'unknown' });
  });

  test('400 -> ExecuteResult {ok: false, responseClass: permanent}; never throws', async () => {
    const { r } = await finish(build({ res: resp(400) }), POST_ACTION());
    expect(r).toMatchObject({ ok: false, responseClass: 'permanent', status: 400 });
  });

  test('a 200 whose success_condition is false is permanent', async () => {
    const { r } = await finish(build({ res: resp(200, {}, '{"status":"rejected"}'), op: { successCondition: { '==': [{ var: 'status' }, 'accepted'] } } }), POST_ACTION());
    expect(r).toMatchObject({ ok: false, responseClass: 'permanent' });
  });

  test('an SSRF block is permanent (and the ledger row is written)', async () => {
    const f = build({ res: new BlockedRequestError('private address refused') });
    const { outcome, r, t } = await finish(f, POST_ACTION());
    expect(outcome).toMatchObject({ kind: 'error', blocked: true });
    expect(r).toMatchObject({ ok: false, responseClass: 'permanent' });
    expect(t.pending).toHaveLength(1);
  });

  test('success -> ExecuteResult {ok: true} without a responseClass', async () => {
    const { r } = await finish(build(), POST_ACTION());
    expect(r).toMatchObject({ ok: true });
    expect((r as { responseClass?: string }).responseClass).toBeUndefined();
  });

  test('a pre_call 503 returns an ExecuteResult (never FinishRetry) with responseClass retryable; execute still returns ok:false', async () => {
    const { r } = await finish(build({ res: resp(503) }), call({ context: 'pre_call' }));
    expect(r).toMatchObject({ ok: false, responseClass: 'retryable' });
    const e = await build({ res: resp(503) }).svc.execute(ctx, call());
    expect(e).toMatchObject({ ok: false, status: 503, responseClass: 'retryable' });
    expect('retryInSeconds' in e).toBe(false);
  });

  test('a service-identity form_action timeout via execute is an ExecuteResult carrying responseClass unknown', async () => {
    const e = await build({ res: sock('ETIMEDOUT') }).svc.execute(svcCtx, call());
    expect(e).toMatchObject({ ok: false, responseClass: 'unknown' });
  });

  test('finishCall never throws for an upstream failure; a repeated finish returns the same directive and leaves one ledger row', async () => {
    const f = build({ res: resp(503) });
    const ledger = (f.svc as unknown as { ledger: { log: (...a: unknown[]) => Promise<string> } }).ledger;
    ledger.log = async (_cx: unknown, row: unknown, t?: unknown) => {
      const r = row as LedgerRow;
      const tt = t as FakeTx;
      if (tt.pending.some((x) => x.id === r.id)) throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'integration_calls_pkey' });
      tt.pending.push(r);
      return r.id as string;
    };
    const t = new FakeTx();
    const p = await f.svc.prepareCall(t as never, ctx, POST_ACTION());
    const o = await f.svc.performCall(p);
    const a = await f.svc.finishCall(t as never, ctx, p, o);
    const b = await f.svc.finishCall(t as never, ctx, p, o);
    asRetry(a);
    asRetry(b);
    expect(t.pending).toHaveLength(1);
  });

  test.each([409, 422])('HTTP %i on a post_action POST -> permanent ExecuteResult', async (status) => {
    const { r } = await finish(build({ res: resp(status), op: { idempotent: true } }), POST_ACTION());
    expect(r).toMatchObject({ ok: false, status, responseClass: 'permanent' });
  });

  // Frozen spec text (Rev 7b F2): 'retryable' = 429, 502, 503, 504, and a retryable outcome is re-sent even for a
  // non-idempotent operation. An amendment (502/504 from a gateway may hide an applied effect) is proposed to the planner;
  // these tests pin today's behaviour and must change together with the spec.
  test.each([429, 502, 503, 504])('HTTP %i on a NON-idempotent post_action -> FinishRetry (frozen spec text)', async (status) => {
    asRetry((await finish(build({ res: resp(status), op: { idempotent: false } }), POST_ACTION())).r);
  });

  test('a redirected exchange: 503 at the final URL on a NON-idempotent op is unknown (an earlier hop was sent): ExecuteResult, never FinishRetry', async () => {
    const moved = { ...resp(503), url: 'http://api.test/v1/elsewhere' };
    const { r } = await finish(build({ res: moved, op: { idempotent: false } }), POST_ACTION());
    expect(r).toMatchObject({ ok: false, status: 503, responseClass: 'unknown' });
    for (const status of [429, 502, 504]) {
      expect((await finish(build({ res: { ...resp(status), url: 'http://api.test/v1/elsewhere' }, op: { idempotent: false } }), POST_ACTION())).r).toMatchObject({ responseClass: 'unknown' });
    }
  });

  test('a redirected exchange on an IDEMPOTENT op still retries; the same URL (not redirected) is unchanged', async () => {
    asRetry((await finish(build({ res: { ...resp(503), url: 'http://api.test/v1/elsewhere' }, op: { idempotent: true } }), POST_ACTION())).r);
    const same = await finish(build({ res: resp(503), op: { idempotent: false } }), POST_ACTION());
    asRetry(same.r);
    expect(same.outcome).toMatchObject({ kind: 'response', redirected: false });
  });
});

describe('[integrations] CallOutcome.sent (Rev 7b F2)', () => {
  const outcomeOf = async (res: HttpResult | Error, opts: { signal?: AbortSignal } = {}) => {
    const f = build({ res });
    const p = await f.svc.prepareCall(tx(), ctx, POST_ACTION());
    return { f, outcome: await f.svc.performCall(p, opts) };
  };
  test.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])('%s -> sent false', async (c) => {
    expect((await outcomeOf(sock(c))).outcome).toMatchObject({ kind: 'error', sent: false, blocked: false });
  });
  test.each([['ENETUNREACH', 'connect'], ['EHOSTUNREACH', 'connect'], ['EHOSTUNREACH', 'getaddrinfo']])('%s from syscall %s -> sent false', async (c, syscall) => {
    expect((await outcomeOf(Object.assign(sock(c), { syscall }))).outcome).toMatchObject({ kind: 'error', sent: false });
  });
  test.each([['EHOSTUNREACH', 'read'], ['EHOSTUNREACH', 'write'], ['ENETUNREACH', 'read'], ['EHOSTUNREACH', undefined]])('%s mid-stream (syscall %s) -> sent true', async (c, syscall) => {
    expect((await outcomeOf(Object.assign(sock(c), { syscall }))).outcome).toMatchObject({ kind: 'error', sent: true });
  });
  test.each(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET'])('%s -> sent true (conservative)', async (c) => {
    expect((await outcomeOf(sock(c))).outcome).toMatchObject({ kind: 'error', sent: true });
  });
  test('a transport error without a code (timeout text, size cap, redirect limit) -> sent true', async () => {
    expect((await outcomeOf(new Error('Timed out after 5000 ms'))).outcome).toMatchObject({ kind: 'error', sent: true });
  });
  test('a render error, an SSRF block: sent false', async () => {
    const f = build({ res: new BlockedRequestError('private address refused') });
    expect(await f.svc.performCall(await f.svc.prepareCall(tx(), ctx, POST_ACTION()))).toMatchObject({ kind: 'error', blocked: true, sent: false });
    const h = build({ op: { method: 'GET', body: null, path: '/pincode/{{inputs.pin}}' } });
    const blocked = await h.svc.prepareCall(tx(), ctx, POST_ACTION({ inputs: { pin: '..' } }));
    expect(await h.svc.performCall(blocked)).toMatchObject({ kind: 'error', blocked: true, sent: false });
    expect(h.sent).toHaveLength(0);
  });
  test('an abort before the exchange started: sent false, never reaches the transport', async () => {
    const ac = new AbortController();
    ac.abort();
    const { f, outcome } = await outcomeOf(resp(200), { signal: ac.signal });
    expect(outcome).toMatchObject({ kind: 'error', sent: false });
    expect(f.sent).toHaveLength(0);
  });
  test('an abort while the exchange is in flight: sent true (the request may have been written and may still complete)', async () => {
    const ac = new AbortController();
    const f = build({ res: () => new Promise<never>(() => undefined) as never });
    // a transport that never answers
    const p = await f.svc.prepareCall(tx(), ctx, POST_ACTION());
    const pending = f.svc.performCall(p, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    expect(await pending).toMatchObject({ kind: 'error', sent: true, aborted: true });
  });
});

