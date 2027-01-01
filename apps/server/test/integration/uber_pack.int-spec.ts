// CE-I3 T4c: the Uber pack end to end against the Uber mock: the client-credentials token is fetched from the pinned base, one token
// serves several calls, and neither the token nor the client secret reaches the ledger or the audit log.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';

jest.setTimeout(60_000);

const CLIENT_SECRET = 'uber-client-secret-9876';

describe('[integrations] uber pack', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let key: string;

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', UBER_API_BASE: `${mocks.url}/uber` } });
    ws = (await makeWorkspace('alice')).id;
    const inst = await as('alice').post(`/v1/workspaces/${ws}/vendors/connectors`).send({ provider: 'uber', environment: 'sandbox', name: 'Uber', clientId: 'cid-demo', secret: CLIENT_SECRET });
    expect(inst.status).toBe(201);
    [{ key }] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [inst.body.id]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });
  beforeEach(async () => {
    await mocks.reset();
    await fetch(`${mocks.url}/uber/_admin/reset`, { method: 'POST' });
  });

  const exec = (operation: string, inputs: Record<string, unknown>) => as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${key}.${operation}`, inputs });
  const tokenCalls = async () => (await mocks.requests('/uber/oauth/token')).length;

  test('searches the fleet with a fetched token, reuses it for the next call, and keeps token and secret out of the ledger and audit', async () => {
    const a = await exec('search_fleet', { q: 'MH', size: 3 });
    expect([a.status, a.body.ok]).toEqual([200, true]);
    expect(a.body.output.items.length).toBeGreaterThan(0);
    const b = await exec('search_fleet', { size: 2 });
    expect(b.body.ok).toBe(true);
    expect(await tokenCalls()).toBe(1);
    for (const needle of ['ubt_', CLIENT_SECRET]) {
      const calls = await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where workspace_id = $1 and (inputs::text like $2 or output::text like $2 or coalesce(error,'') like $2)`, [ws, `%${needle}%`]);
      const audit = await adminSql<{ n: number }>(`select count(*)::int n from public.audit_log where workspace_id = $1 and data::text like $2`, [ws, `%${needle}%`]);
      expect([needle, calls[0].n, audit[0].n]).toEqual([needle, 0, 0]);
      expect(JSON.stringify([a.body, b.body])).not.toContain(needle);
    }
  });

  test('assign then search shows the driver; an expired token is refetched on the next call', async () => {
    const first = await exec('search_fleet', { size: 1 });
    const vehicle = first.body.output.items[0].vehicle_id as string;
    const asg = await exec('assign_vehicle', { vehicle_id: vehicle, driver_id: 'D-DEMO-1' });
    expect([asg.status, asg.body.ok]).toEqual([200, true]);
    const before = await tokenCalls(); // the cached token may come from an earlier test
    await fetch(`${mocks.url}/uber/_admin/oauth-expire`, { method: 'POST' });
    const rejected = await exec('search_fleet', { q: vehicle });
    expect(rejected.body.ok).toBe(false); // the vendor refused the old token; it is dropped
    const again = await exec('search_fleet', { q: vehicle });
    expect(again.body.output.items[0].assigned_driver_id).toBe('D-DEMO-1');
    expect((await tokenCalls()) - before).toBe(1);
  });
});
