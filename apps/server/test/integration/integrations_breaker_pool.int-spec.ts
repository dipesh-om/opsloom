// Track O Task 16b: a gated call uses ONE pool connection (the gate reads and elects on the caller's transaction), so as many
// concurrent gated calls as there are pool connections cannot deadlock waiting for a second one.
import { randomUUID } from 'node:crypto';
import type { TenantContext } from '../../src/common/request-context';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeConnector, makeOperation, makeWorkspace } from '../support/factories';
import { type Mocks, startMocks } from '../support/mocks';
import { SEED } from '../support/tokens';

const POOL = 4;

describe('[integrations] circuit breaker pool use', () => {
  let t: TestApp;
  let mocks: Mocks;
  let svc: IntegrationsService;
  let ws: string;
  let ref: string;
  let key: string;
  const alice = (): TenantContext => ({ workspaceId: ws, requestId: `req-${randomUUID().slice(0, 8)}`, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} } });
  const call = () => svc.execute(alice(), { operation: ref, inputs: {}, context: 'pre_call', requireReadOnly: true });

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', DB_POOL_MAX: String(POOL) } });
    svc = t.app.get(IntegrationsService);
    ws = (await makeWorkspace('alice')).id;
    const c = await makeConnector(ws, { baseUrl: mocks.url });
    const op = await makeOperation(c.id, { key: 'pin', path: '/pincode', readOnly: true, inputs: [], outputMapping: {} });
    ref = `${c.key}.${op.key}`;
    key = ref;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('POOL concurrent gated calls on a closed circuit, then on an open one, neither deadlocks', async () => {
    const ok = await Promise.all(Array.from({ length: POOL }, call));
    expect(ok.every((r) => r.status !== null)).toBe(true);
    await adminSql(`insert into public.circuit_breakers (workspace_id, operation_key, state, consecutive_failures, opened_at) values ($1, $2, 'open', 5, now())`, [ws, key]);
    const res = await Promise.allSettled(Array.from({ length: POOL }, call));
    expect(res.every((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'circuit_open')).toBe(true);
    // expired: one probe among POOL concurrent callers, all finish
    await adminSql(`update public.circuit_breakers set opened_at = now() - interval '61 seconds' where workspace_id = $1`, [ws]);
    await mocks.fault({ method: 'GET', path: '/pincode', status: 200, times: 1, delayMs: 500, body: { ok: true } }); // the probe stays in flight while the others are refused
    const probing = await Promise.allSettled(Array.from({ length: POOL }, call));
    expect(probing.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  }, 30_000);
});
