import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropAccessGrants, dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { cleanPlatformFixtures, PLATFORM_GATE_CASES, resolveCase } from '../support/platform-gate-cases';
import { SEED } from '../support/tokens';

jest.setTimeout(60_000);

const MUTATING = PLATFORM_GATE_CASES.filter((c) => c.mutating);
const now = async (): Promise<string> => (await adminSql<{ since: string }>(`select clock_timestamp()::text as since`))[0].since;
const successRows = (since: string): Promise<Array<{ action: string; actor_id: string; workspace_id: string | null; reason: string | null }>> =>
  adminSql(`select action, actor_id, workspace_id, reason from public.platform_audit_log where created_at >= $1::timestamptz and action not like 'denied.platform.%' order by created_at`, [since]);
const workspaceRows = (since: string, ws?: string): Promise<Array<{ action: string; workspace_id: string }>> =>
  adminSql(`select action, workspace_id from public.audit_log where created_at >= $1::timestamptz and action like 'platform.%' and ($2::uuid is null or workspace_id = $2::uuid)`, [since, ws ?? null]);
const deniedTotal = async (actor: string, action: string): Promise<number> =>
  (await adminSql<{ n: number }>(`select coalesce(sum((data->>'count')::int), 0)::int as n from public.platform_audit_log where actor_id = $1 and action = $2`, [actor, action]))[0].n;

describe('[platform-admin] every mutating platform action is audited', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    await adminSql(`update identity.users set email_verified = true where email = 'carol@example.com'`);
  });
  afterEach(async () => {
    await dropAccessGrants();
    await cleanPlatformFixtures();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the matrix has mutating rows to cover', () => expect(MUTATING.length).toBeGreaterThanOrEqual(12));

  test.each(MUTATING)('$method $template writes one platform row (and one workspace row when it targets a workspace)', async (c) => {
    const req = await resolveCase(c);
    const caller = c.caller ?? 'pat';
    const since = await now();
    const r = await as(caller)[c.method](req.path).send(req.body ?? {});
    expect([r.status, r.body]).toEqual([expect.any(Number), r.body]);
    expect(r.status).toBeLessThan(300);
    const platform = await successRows(since);
    expect(platform).toHaveLength(1);
    expect(platform[0].actor_id).toBe(SEED.users[caller]);
    const ws = await workspaceRows(since);
    if (c.targetsWorkspace) {
      expect(req.workspaceId).toBeDefined();
      expect(platform[0].workspace_id).toBe(req.workspaceId);
      expect(ws).toEqual([{ action: platform[0].action, workspace_id: req.workspaceId }]);
    } else {
      expect(ws).toEqual([]);
    }
  });

  test('a denied attempt is audited as denied.platform.<action>, for a non-member and for a viewer', async () => {
    for (const c of MUTATING) {
      const action = `denied.platform.${c.action}`;
      for (const user of ['alice', 'vera'] as const) {
        const before = await deniedTotal(SEED.users[user], action);
        const r = await as(user)[c.method](c.path()).send(c.body ?? {});
        expect([c.action, user, r.status]).toEqual([c.action, user, 403]);
        expect([c.action, user, await deniedTotal(SEED.users[user], action)]).toEqual([c.action, user, before + 1]);
      }
    }
  });

  test('failing actions (409, 404) write no success row, no workspace row and no denied row', async () => {
    const active = (await makeWorkspace('alice')).id;
    const slug = (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [active]))[0].slug;
    const failing: Array<{ what: string; call: () => Promise<{ status: number }>; status: number }> = [
      { what: 'resume of an active workspace', status: 409, call: async () => as('quinn').post(`/v1/platform/workspaces/${active}/resume`).send({ reason: 'matrix check' }) },
      { what: 'delete of a workspace that is not suspended', status: 409, call: async () => as('pat').post(`/v1/platform/workspaces/${active}/delete`).send({ confirmSlug: slug, reason: 'matrix check' }) },
      { what: 'restore of an active workspace', status: 409, call: async () => as('pat').post(`/v1/platform/workspaces/${active}/restore`).send({ reason: 'matrix check' }) },
      { what: 'suspend of an unknown workspace', status: 404, call: async () => as('quinn').post(`/v1/platform/workspaces/${randomUUID()}/suspend`).send({ reason: 'matrix check' }) },
      { what: 'revoke of an unknown grant', status: 404, call: async () => as('quinn').post(`/v1/platform/access-grants/${randomUUID()}/revoke`).send({}) },
      { what: 'replay of an unknown dead letter', status: 404, call: async () => as('quinn').post('/v1/platform/dlq/wb_dlq/0190ffff-0000-7000-8000-000000000999/replay').send({ reason: 'matrix check' }) },
      { what: 'discard of an unknown dead letter', status: 404, call: async () => as('quinn').post('/v1/platform/dlq/wb_dlq/0190ffff-0000-7000-8000-000000000999/discard').send({ reason: 'matrix check' }) },
    ];
    for (const f of failing) {
      const since = await now();
      const totals = await Promise.all(['quinn', 'pat'].map((u) => deniedTotal(SEED.users[u as 'quinn' | 'pat'], `denied.platform.${f.what}`)));
      const r = await f.call();
      expect([f.what, r.status]).toEqual([f.what, f.status]);
      expect([f.what, await successRows(since)]).toEqual([f.what, []]);
      expect([f.what, await workspaceRows(since)]).toEqual([f.what, []]);
      expect(totals).toHaveLength(2);
      expect(await adminSql(`select 1 from public.platform_audit_log where created_at >= $1::timestamptz and action like 'denied.platform.%' and actor_id in ($2, $3)`, [since, SEED.users.quinn, SEED.users.pat])).toEqual([]);
    }
  });

  test('a retry of ids that match no job leaves a platform-only trace (jobs.retry_attempted) and no workspace row', async () => {
    const since = await now();
    const r = await as('quinn').post('/v1/platform/jobs/retry').send({ ids: [randomUUID()], reason: 'matrix check' });
    expect(r.status).toBe(200);
    expect(r.body.retried).toEqual([]);
    expect((await successRows(since)).map((x) => x.action)).toEqual(['platform.jobs.retry_attempted']);
    expect(await workspaceRows(since)).toEqual([]);
  });

  test('the user lookup (a read) is audited once, platform side only', async () => {
    const since = await now();
    // A lookup is coalesced per actor, minute and e-mail (private.platform_audit_insert): a second lookup of the same address in the same minute raises the
    // count of the FIRST row, which is older than `since`. Other specs look carol up (platform_members), so an address of this run's own is used: the row is new.
    const email = `lookup.once.${Date.now()}@example.com`;
    expect((await as('pat').get(`/v1/platform/users?email=${email}`)).status).toBe(200);
    expect((await successRows(since)).map((x) => x.action)).toEqual(['platform.users.lookup']);
    expect(await workspaceRows(since)).toEqual([]);
  });

  test('other reads write nothing', async () => {
    const since = await now();
    for (const c of PLATFORM_GATE_CASES.filter((x) => !x.mutating && x.action !== 'users.lookup' && x.action !== 'audit.export' && !x.action.startsWith('audit.export_jobs.'))) {
      expect([c.action, (await as(c.caller ?? 'pat')[c.method](c.path())).status]).toEqual([c.action, 200]);
    }
    expect(await successRows(since)).toEqual([]);
    expect(await workspaceRows(since)).toEqual([]);
  });
});
