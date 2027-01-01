// Track O Task 15: the atomic per-actor per-operation rate limit, at service level against the mock server.
// Task 16 adds the HTTP-level variant (70 concurrent POST /v1/integrations/execute: 60 x 200, 10 x 429 rate_limited).
import { randomUUID } from 'node:crypto';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { RATE_LIMIT_PER_MINUTE, takeUserSlot } from '../../src/modules/integrations/rate-limit';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeConnector, makeOperation, makeWorkspace } from '../support/factories';
import { type Mocks, startMocks } from '../support/mocks';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const user = (name: keyof typeof SEED.users): Actor => ({ kind: 'user', userId: SEED.users[name], roles: ['owner'], attributes: {} });
const ctxOf = (ws: string, actor: Actor): TenantContext => ({ workspaceId: ws, actor, requestId: `req-${randomUUID().slice(0, 8)}` });

/** The limit window is one wall-clock minute: near its end, wait for the next one so a burst stays inside a single window. */
async function inFreshWindow(): Promise<void> {
  const into = Date.now() % 60_000;
  if (into > 40_000) await new Promise((r) => setTimeout(r, 60_000 - into + 50));
}

describe('[integrations] rate limit', () => {
  let t: TestApp;
  let mocks: Mocks;
  let svc: IntegrationsService;
  let db: DbService;
  let ws: string;
  let ref: string;
  let opId: string;
  let otherRef: string;
  let otherOpId: string;
  const run = (ctx: TenantContext, operation: string) => svc.execute(ctx, { operation, inputs: {}, context: 'test' });
  const ledgerRows = async (op: string, actor?: string) =>
    (await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where workspace_id = $1 and operation_id = $2 and ($3::uuid is null or actor_id = $3)`, [ws, op, actor ?? null]))[0].n;
  const slotRows = (op: string) => adminSql<{ actor_id: string; count: number }>(`select actor_id, count from public.integration_rate where workspace_id = $1 and operation_id = $2`, [ws, op]);

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' } });
    svc = t.app.get(IntegrationsService);
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const c = await makeConnector(ws, { baseUrl: mocks.url });
    const op = await makeOperation(c.id, { key: 'reflect', path: '/echo', readOnly: true, inputs: [], outputMapping: {} });
    const op2 = await makeOperation(c.id, { key: 'reflect2', path: '/echo', readOnly: true, inputs: [], outputMapping: {} });
    ref = `${c.key}.${op.key}`;
    opId = op.id;
    otherRef = `${c.key}.${op2.key}`;
    otherOpId = op2.id;
  });
  afterEach(() => mocks.reset());
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('70 concurrent calls: exactly 60 run, 10 get rate_limited, 60 ledger rows, upstream hit 60 times', async () => {
    await inFreshWindow();
    const alice = ctxOf(ws, user('alice'));
    const res = await Promise.allSettled(Array.from({ length: 70 }, () => run(alice, ref)));
    const ok = res.filter((r) => r.status === 'fulfilled');
    const limited = res.filter((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'rate_limited');
    expect(ok).toHaveLength(RATE_LIMIT_PER_MINUTE);
    expect(limited).toHaveLength(10);
    expect(await ledgerRows(opId)).toBe(60);
    expect(await mocks.requests('/echo')).toHaveLength(60);
  });

  test('HTTP: 70 concurrent POST /v1/integrations/execute: 60 x 200, 10 x 429 rate_limited, 60 ledger rows', async () => {
    await inFreshWindow();
    const connectorId = (await adminSql<{ connector_id: string }>(`select connector_id from public.connector_operations where id = $1`, [opId]))[0].connector_id;
    const key = (await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [connectorId]))[0].key;
    const op = await makeOperation(connectorId, { key: 'http_burst', path: '/echo', readOnly: true, inputs: [], outputMapping: {} });
    await as('alice').get('/v1/workspaces').expect(200); // token is cached before the burst
    const res = await Promise.all(Array.from({ length: 70 }, () => as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${key}.http_burst`, inputs: {} })));
    const ok = res.filter((r) => r.status === 200);
    const limited = res.filter((r) => r.status === 429);
    expect(ok).toHaveLength(RATE_LIMIT_PER_MINUTE);
    expect(ok.every((r) => r.body.ok === true)).toBe(true);
    expect(limited).toHaveLength(10);
    expect(limited.every((r) => r.body.code === 'rate_limited')).toBe(true);
    expect(res.filter((r) => r.status !== 200 && r.status !== 429)).toHaveLength(0);
    expect(await ledgerRows(op.id)).toBe(60);
    expect(await mocks.requests('/echo')).toHaveLength(60);
  });

  test('limits are per actor and per operation', async () => {
    await inFreshWindow();
    const connectorId = (await adminSql<{ connector_id: string }>(`select connector_id from public.connector_operations where id = $1`, [opId]))[0].connector_id;
    const iso = await makeOperation(connectorId, { key: 'iso', path: '/echo', readOnly: true, inputs: [], outputMapping: {} });
    const isoRef = `${(await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [connectorId]))[0].key}.iso`;
    const alice = ctxOf(ws, user('alice'));
    const bob = ctxOf(ws, user('bob'));
    const now = new Date();
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) expect(await db.withTenant(alice, (tx) => takeUserSlot(tx, ws, SEED.users.alice, iso.id, now))).toBe(true);
    await expect(run(alice, isoRef)).rejects.toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: expect.any(Number) } });
    expect((await run(bob, isoRef)).ok).toBe(true);
    expect((await run(alice, otherRef)).ok).toBe(true);
    expect(await ledgerRows(iso.id, SEED.users.bob)).toBe(1);
    expect(await ledgerRows(iso.id, SEED.users.alice)).toBe(0);
    expect(await ledgerRows(otherOpId, SEED.users.alice)).toBe(1);
  });

  test('a new minute window resets and purges the old row', async () => {
    const op = (await makeOperation((await adminSql<{ connector_id: string }>(`select connector_id from public.connector_operations where id = $1`, [otherOpId]))[0].connector_id, { key: 'fresh', path: '/echo', readOnly: true, inputs: [], outputMapping: {} })).id;
    const ctx = ctxOf(ws, user('alice'));
    const now = new Date();
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) expect(await db.withTenant(ctx, (tx) => takeUserSlot(tx, ws, SEED.users.alice, op, now))).toBe(true);
    expect(await db.withTenant(ctx, (tx) => takeUserSlot(tx, ws, SEED.users.alice, op, now))).toBe(false);
    expect(await slotRows(op)).toEqual([{ actor_id: SEED.users.alice, count: 61 }]);
    const later = new Date(now.getTime() + 60_000);
    expect(await db.withTenant(ctx, (tx) => takeUserSlot(tx, ws, SEED.users.alice, op, later))).toBe(true);
    expect(await slotRows(op)).toEqual([{ actor_id: SEED.users.alice, count: 1 }]);
  });
});
