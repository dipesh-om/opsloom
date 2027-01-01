// CE-L4: the periodic re-check of verified custom login hosts (wb_host_reverify; docs/reference/features/workspace-branding.md).
import { randomUUID } from 'node:crypto';
import { SystemSchedulers } from '../../src/modules/jobs/system-schedulers';
import { BrandingHostService, HOST_MISS_LIMIT, HOST_TXT_RESOLVER, type HostTxtResolver } from '../../src/modules/workspace/branding-host.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[security] [platform] custom host re-verification', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let svc: BrandingHostService;
  const dns = new Map<string, string[]>();
  let queries: string[] = [];
  let onQuery: (() => Promise<void>) | null = null;
  let failWith: Error | null = null;
  const tag = randomUUID().replace(/-/g, '').slice(0, 8);
  let n = 0;

  beforeAll(async () => {
    const fake: HostTxtResolver = {
      txt: async (name) => {
        queries.push(name);
        await onQuery?.();
        if (failWith) throw failWith;
        return dns.get(name) ?? [];
      },
    };
    t = await createTestApp({ providers: [{ provide: HOST_TXT_RESOLVER, useValue: fake }] });
    svc = t.app.get(BrandingHostService);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    dns.clear();
    queries = [];
    onQuery = null;
    failWith = null;
    // hosts verified by other specs in this database are not due, so a tick here only sees this spec's workspaces
    await adminSql(`update public.workspaces set branding_host_checked_at = now() where branding_host_verified`);
  });

  const row = async (id: string) => (await adminSql<{ v: boolean; m: number; c: Date | null }>(`select branding_host_verified v, branding_host_misses m, branding_host_checked_at c from public.workspaces where id = $1`, [id]))[0]!;
  const audits = (id: string, action: string) => adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = $2 order by id`, [id, action]);
  const makeDue = (id: string) => adminSql(`update public.workspaces set branding_host_checked_at = now() - interval '7 hours' where id = $1`, [id]);

  /** A workspace with a verified host whose record is published. */
  async function verified(): Promise<{ id: string; host: string; name: string; value: string }> {
    const w = await makeWorkspace('carol', { bob: 'member' });
    const host = `h${++n}-${tag}.acme.example`;
    expect((await as('carol').patch(`/v1/workspaces/${w.id}`).send({ settings: { branding: { host } } })).status).toBe(200);
    const c = await as('carol').get(`/v1/workspaces/${w.id}/branding/host`);
    dns.set(c.body.recordName, [c.body.recordValue]);
    expect((await as('carol').post(`/v1/workspaces/${w.id}/branding/host/verify`)).status).toBe(200);
    queries = [];
    return { id: w.id, host, name: c.body.recordName, value: c.body.recordValue };
  }

  test('a host whose record is still there stays verified, is stamped, and is not asked again until it is due', async () => {
    const h = await verified();
    await makeDue(h.id);
    expect(await svc.reverify()).toMatchObject({ checked: 1, unverified: 0, released: 0 });
    expect(queries).toEqual([h.name]);
    const r = await row(h.id);
    expect([r.v, r.m]).toEqual([true, 0]);
    expect(Date.now() - r.c!.getTime()).toBeLessThan(60_000);
    queries = [];
    expect((await svc.reverify()).checked).toBe(0);
    expect(queries).toEqual([]);
  });

  test('[security] a missing record counts misses; the third in a row unverifies, audits, and keeps the token', async () => {
    const h = await verified();
    dns.delete(h.name);
    for (let i = 1; i < HOST_MISS_LIMIT; i++) {
      await makeDue(h.id);
      await svc.reverify();
      expect(await row(h.id)).toMatchObject({ v: true, m: i });
    }
    await makeDue(h.id);
    expect(await svc.reverify()).toMatchObject({ unverified: 1 });
    expect(await row(h.id)).toMatchObject({ v: false, m: 0 });
    expect((await audits(h.id, 'workspace.branding_host_unverified'))[0]!.data).toEqual({ host: h.host, misses: HOST_MISS_LIMIT });
    // the record comes back: one click verifies again with the same token
    const c = await as('carol').get(`/v1/workspaces/${h.id}/branding/host`);
    expect(c.body).toMatchObject({ verified: false, recordValue: h.value });
    dns.set(h.name, [h.value]);
    expect((await as('carol').post(`/v1/workspaces/${h.id}/branding/host/verify`)).status).toBe(200);
  });

  test('a record that comes back resets the miss count; a resolver that throws is a miss, never a crash', async () => {
    const h = await verified();
    dns.delete(h.name);
    await makeDue(h.id);
    await svc.reverify();
    expect((await row(h.id)).m).toBe(1);
    dns.set(h.name, [h.value]);
    await makeDue(h.id);
    await svc.reverify();
    expect(await row(h.id)).toMatchObject({ v: true, m: 0 });
    failWith = new Error('SERVFAIL');
    await makeDue(h.id);
    await expect(svc.reverify()).resolves.toMatchObject({ checked: 1 });
    expect((await row(h.id)).m).toBe(1);
  });

  test('[security] a host changed while the DNS answer is pending is not touched by the stale result', async () => {
    const h = await verified();
    dns.delete(h.name);
    await makeDue(h.id);
    onQuery = async () => {
      onQuery = null;
      await as('carol').patch(`/v1/workspaces/${h.id}`).send({ settings: { branding: { host: `moved-${tag}.acme.example` } } });
    };
    await svc.reverify();
    const r = await row(h.id);
    expect([r.v, r.m]).toEqual([false, 0]); // the host change cleared the flag; the stale miss was not counted
    expect(await audits(h.id, 'workspace.branding_host_unverified')).toHaveLength(0);
  });

  test('[security] a tick where five or more hosts all miss is read as a resolver outage: no miss is counted', async () => {
    const hs = [];
    for (let i = 0; i < 5; i++) hs.push(await verified());
    for (const h of hs) {
      dns.delete(h.name);
      await makeDue(h.id);
    }
    expect((await svc.reverify()).checked).toBe(5);
    for (const h of hs) expect(await row(h.id)).toMatchObject({ v: true, m: 0 });
  });

  test('[security] a suspended workspace releases its verified host (so it no longer blocks others); the token is kept', async () => {
    const h = await verified();
    await adminSql(`update public.workspaces set status = 'suspended', status_reason = 'test' where id = $1`, [h.id]);
    expect(await svc.reverify()).toMatchObject({ released: 1 });
    expect((await row(h.id)).v).toBe(false);
    expect((await audits(h.id, 'workspace.branding_host_released'))[0]!.data).toEqual({ host: h.host, status: 'suspended' });
    expect((await adminSql(`select token from public.workspace_host_challenges where workspace_id = $1`, [h.id]))[0]!.token).toBe(h.value.replace('wb-verify=', ''));
    expect(queries).toEqual([]); // no DNS for a workspace that is not active
  });

  test('the scheduler id runs the handler and records the tick', async () => {
    const h = await verified();
    await makeDue(h.id);
    await t.app.get(SystemSchedulers).runTick('wb_host_reverify');
    expect(queries).toEqual([h.name]);
    const run = await adminSql<{ last_status: string }>(`select last_status from public.scheduler_runs where job = 'wb_host_reverify'`);
    expect(run[0]!.last_status).toBe('ok');
  });
  test('[security] misses do not carry over a host change: miss twice, change host, verify, miss once, still verified', async () => {
    const h = await verified();
    dns.delete(h.name);
    for (let i = 0; i < 2; i++) {
      await makeDue(h.id);
      await svc.reverify();
    }
    expect((await row(h.id)).m).toBe(2);
    const host2 = `moved${++n}-${tag}.acme.example`;
    expect((await as('carol').patch(`/v1/workspaces/${h.id}`).send({ settings: { branding: { host: host2 } } })).status).toBe(200);
    expect(await row(h.id)).toMatchObject({ v: false, m: 0 });
    const c = await as('carol').get(`/v1/workspaces/${h.id}/branding/host`);
    dns.set(c.body.recordName, [c.body.recordValue]);
    expect((await as('carol').post(`/v1/workspaces/${h.id}/branding/host/verify`)).status).toBe(200);
    expect(await row(h.id)).toMatchObject({ v: true, m: 0 });
    dns.delete(c.body.recordName);
    await makeDue(h.id);
    await svc.reverify();
    expect(await row(h.id)).toMatchObject({ v: true, m: 1 });
    // verify itself also clears the count (a host re-verified after a miss starts clean)
    dns.set(c.body.recordName, [c.body.recordValue]);
    await adminSql(`update public.workspaces set branding_host_verified = false where id = $1`, [h.id]);
    expect((await as('carol').post(`/v1/workspaces/${h.id}/branding/host/verify`)).status).toBe(200);
    expect((await row(h.id)).m).toBe(0);
  });
});
