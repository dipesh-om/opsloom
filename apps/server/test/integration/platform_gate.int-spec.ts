import { PLATFORM_PERMISSION_KEYS, PLATFORM_PERMISSION_MIN_ROLE, PlatformMeDTOSchema } from '@wb/types';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { InternalTokenService } from '../../src/modules/auth/internal-token.service';
import { PlatformModule } from '../../src/modules/platform/platform.module';
import { assertPlatformRoutes, isPlatformPath } from '../../src/modules/platform/platform-routes.check';
import { PlatformAuditService } from '../../src/modules/platform/platform-audit.service';
import type { PlatformAuditCtx } from '../../src/modules/platform/platform-audit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makePlatformMember, makeWorkspace, removePlatformMember } from '../support/factories';
import { as, http } from '../support/http';
import { PLATFORM_GATE_CASES } from '../support/platform-gate-cases';
import { PlatformProbeModule } from '../support/platform-probe';
import { SEED } from '../support/tokens';

/*
 * Track X1 Task 3. The plan's role-change and denied-audit tests call `/v1/platform/workspaces` (Task 5); until that route
 * exists they run against the test-only `/v1/platform/_probe/*` routes (support/platform-probe.ts), which carry the same
 * guard. The `PLATFORM_GATE_CASES` table and its "equals the registered routes" test arrive with Task 11.
 */
describe('[platform-admin] platform gate', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ imports: [PlatformProbeModule] });
  });
  afterAll(async () => {
    await removePlatformMember('dave');
    await t?.close();
  });

  test('GET /v1/platform/me for a non-member returns role null (200)', async () => {
    const r = await as('alice').get('/v1/platform/me');
    expect(r.status).toBe(200);
    expect(PlatformMeDTOSchema.parse(r.body)).toMatchObject({ role: null, permissions: [], userId: SEED.users.alice });
  });

  test('GET /v1/platform/me for pat returns owner with every permission', async () =>
    expect((await as('pat').get('/v1/platform/me')).body).toMatchObject({ role: 'platform_owner', permissions: [...PLATFORM_PERMISSION_KEYS], mfa: 'aal1' }));

  test('GET /v1/platform/me for quinn and vera returns their seeded roles', async () => {
    expect((await as('quinn').get('/v1/platform/me')).body.role).toBe('platform_admin');
    const vera = (await as('vera').get('/v1/platform/me')).body;
    expect(vera).toMatchObject({ role: 'platform_viewer', permissions: ['view_platform'] });
  });

  test('GET /v1/platform/me without a token is 401', async () => expect((await http().get('/v1/platform/me')).status).toBe(401));

  test('role changes apply on the next request (no cross-request cache)', async () => {
    await makePlatformMember('dave', 'platform_viewer');
    expect((await as('dave').get('/v1/platform/_probe/view')).status).toBe(200);
    await makePlatformMember('dave', 'platform_admin');
    expect((await as('dave').get('/v1/platform/_probe/manage')).status).toBe(200);
    await removePlatformMember('dave');
    const r = await as('dave').get('/v1/platform/_probe/view');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('not_platform_member');
  });

  test('a viewer on a manage route is missing_permission with the permission named', async () => {
    const r = await as('vera').get('/v1/platform/_probe/manage');
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_platform_jobs' } });
  });

  test('a platform route never reveals a workspace: no workspace id is set, and a break-glass header is a 400', async () => {
    const r = await as('pat').get('/v1/platform/_probe/view').set('x-wb-break-glass', '0190a000-0000-7000-8000-000000000001');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('bad_request');
    expect((await as('alice').get('/v1/platform/me').set('x-wb-break-glass', 'x')).status).toBe(400);
  });

  test('denied attempts of a non-member are audited once per actor/action/hour', async () => {
    const totals = async () =>
      adminSql<{ n: number; total: number; actor_email: string | null }>(
        `select count(*)::int as n, coalesce(sum((data->>'count')::int), 0)::int as total, max(actor_email) as actor_email
         from platform_audit_log where actor_id = $1 and action = 'denied.platform.probe.view'`,
        [SEED.users.bob],
      ).then((r) => r[0]);
    const before = await totals();
    for (let i = 0; i < 5; i++) expect((await as('bob').get('/v1/platform/_probe/view')).body.code).toBe('not_platform_member');
    const after = await totals();
    // rows are append-only and a rerun in the same minute coalesces into an existing bucket: compare deltas.
    // Five attempts raise the total count by 5 and add at most two rows (two when they straddle an hour boundary).
    expect(after.total - before.total).toBe(5);
    expect(after.n - before.n).toBeLessThanOrEqual(2);
    expect(after.actor_email).toBe('bob@example.com');
    const buckets = await adminSql<{ b: string }>(
      `select data->>'bucket' as b from platform_audit_log where actor_id = $1 and action = 'denied.platform.probe.view' order by created_at desc limit 1`,
      [SEED.users.bob],
    );
    expect(buckets[0].b).toMatch(/:\d{4}-\d\d-\d\dT\d\d$/); // an hour key, not a minute key
  });

  test('a platform owner with no workspace membership has no implicit access to a tenant route (404)', async () => {
    const r = await as('pat').get(`/v1/workspaces/${SEED.ws.acme}/me`);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
    expect((await as('pat').get(`/v1/workspaces/${SEED.ws.globex}/me`)).status).toBe(404);
  });

  test('route discovery on the real app finds /v1/platform/me with its metadata, and the boot check passes on it', () => {
    const mod = t.app.get(PlatformModule, { strict: false });
    const routes = mod.routes();
    const me = routes.find((r) => r.path === '/v1/platform/me');
    expect(me).toBeDefined();
    expect(me!.meta.platform).toMatchObject({ permission: 'signed_in' });
    expect(me!.meta.tenant).toBeUndefined();
    expect(routes.filter((r) => r.path.startsWith('/v1/platform/')).length).toBeGreaterThanOrEqual(3); // me + the two probes
    expect(() => assertPlatformRoutes(routes)).not.toThrow();
  });

  test('a SQL rank refusal inside a handler is a 403 missing_permission and is audited as a denial', async () => {
    const before = await adminSql<{ n: number }>(`select coalesce(sum((data->>'count')::int),0)::int as n from platform_audit_log where actor_id = $1 and action = 'denied.platform.probe.sql_rank'`, [SEED.users.vera]);
    const r = await as('vera').get('/v1/platform/_probe/sql-rank');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('missing_permission');
    const after = await adminSql<{ n: number }>(`select coalesce(sum((data->>'count')::int),0)::int as n from platform_audit_log where actor_id = $1 and action = 'denied.platform.probe.sql_rank'`, [SEED.users.vera]);
    expect(after[0].n - before[0].n).toBe(1);
  });

  test('a refusal of a platform member (missing permission) is audited too, with the permission', async () => {
    await as('vera').get('/v1/platform/_probe/manage');
    // an earlier test in the same minute may have created the bucket row, so read the latest row rather than filter by time
    const rows = await adminSql<{ data: { permission: string } }>(
      `select data from platform_audit_log where actor_id = $1 and action = 'denied.platform.probe.manage' order by created_at desc limit 1`,
      [SEED.users.vera],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ permission: 'manage_platform_jobs', code: 'missing_permission', role: 'platform_viewer' });
  });

  test('an internal token on a platform route is refused', async () => {
    const t2 = await t.app.get(InternalTokenService, { strict: false }).sign({ sub: 'test', scope: 'x' });
    expect((await http().get('/v1/platform/me').set('x-wb-internal', t2)).status).toBe(401); // @Internal() routes only
    // and it grants nothing next to a real platform session either: the header is ignored, the user's own role decides
    expect((await as('vera').get('/v1/platform/_probe/manage').set('x-wb-internal', t2)).body.code).toBe('missing_permission');
  });
});

describe('[platform-admin] platform worker transactions and audit', () => {
  let t: TestApp;
  let db: DbService;
  let audit: PlatformAuditService;
  const actor = (u: keyof typeof SEED.users) => ({ kind: 'user' as const, userId: SEED.users[u], roles: [], attributes: {} });
  const ctx = (u: keyof typeof SEED.users): PlatformAuditCtx & { actor: ReturnType<typeof actor> } => ({ actor: actor(u), requestId: `test-${u}` });
  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    audit = t.app.get(PlatformAuditService, { strict: false });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('withPlatformWorker: a viewer fails the rank check on the first statement (42501), an admin passes', async () => {
    await expect(db.withPlatformWorker(ctx('vera'), SEED.ws.globex, 'platform_admin', async () => 'ran')).rejects.toMatchObject({ code: '42501' });
    await expect(db.withPlatformWorker(ctx('quinn'), SEED.ws.globex, 'platform_admin', async () => 'ran')).resolves.toBe('ran');
    await expect(db.withPlatformWorker(ctx('quinn'), SEED.ws.globex, 'platform_owner', async () => 'ran')).rejects.toMatchObject({ code: '42501' });
    await expect(db.withPlatformWorker(ctx('alice'), SEED.ws.globex, 'platform_viewer', async () => 'ran')).rejects.toMatchObject({ code: '42501' });
  });

  test('writeBoth writes one platform row and one workspace row in the same transaction; rollback leaves neither', async () => {
    const entry = { action: 'test.both', targetType: 'workspace', targetId: SEED.ws.globex, reason: 'test reason' };
    const [{ since }] = await adminSql<{ since: string }>(`select clock_timestamp()::text as since`);
    await expect(
      db.withPlatformWorker(ctx('quinn'), SEED.ws.globex, 'platform_admin', async (tx) => {
        await audit.writeBoth(tx, ctx('quinn'), SEED.ws.globex, entry);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const q = (table: string, action: string) =>
      adminSql(`select actor_id from ${table} where action = $1 and created_at >= $2::timestamptz`, [action, since]);
    expect(await q('platform_audit_log', 'test.both')).toHaveLength(0);
    expect(await q('audit_log', 'platform.test.both')).toHaveLength(0);
    await db.withPlatformWorker(ctx('quinn'), SEED.ws.globex, 'platform_admin', (tx) => audit.writeBoth(tx, ctx('quinn'), SEED.ws.globex, entry));
    expect(await q('platform_audit_log', 'test.both')).toEqual([{ actor_id: SEED.users.quinn }]);
    expect(await q('audit_log', 'platform.test.both')).toEqual([{ actor_id: SEED.users.quinn }]);
  });

  test('actor_email and workspace_slug snapshots are stored; secret-like data keys are scrubbed', async () => {
    const [{ since }] = await adminSql<{ since: string }>(`select clock_timestamp()::text as since`);
    await db.withPlatformWorker(ctx('quinn'), SEED.ws.globex, 'platform_admin', (tx) =>
      audit.writeBoth(tx, ctx('quinn'), SEED.ws.globex, { action: 'test.snap', targetType: 'workspace', targetId: SEED.ws.globex, reason: 'snapshot check', data: { token: 'hunter2', ok: 1 } }),
    );
    const rows = await adminSql<{ actor_email: string; workspace_slug: string; data: Record<string, unknown>; request_id: string }>(
      `select actor_email, workspace_slug, data, request_id from platform_audit_log where action = 'test.snap' and created_at >= $1::timestamptz`,
      [since],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_email: 'quinn@example.com', workspace_slug: 'globex-test', data: { ok: 1 }, request_id: 'test-quinn' });
    expect(JSON.stringify(rows[0].data)).not.toContain('hunter2');
    const ws = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where action = 'platform.test.snap' and created_at >= $1::timestamptz`, [since]);
    expect(JSON.stringify(ws)).not.toContain('hunter2');
  });

  test('inside withPlatformWorker(A) a platform admin who is also a member of B cannot read or write B, and writeBoth(B) throws', async () => {
    const a = await makeWorkspace('alice');
    const b = await makeWorkspace('alice');
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin'), ($3, $2, 'admin')`, [a.id, SEED.users.quinn, b.id]);
    const c = ctx('quinn');
    const seen = await db.withPlatformWorker(c, a.id, 'platform_admin', async (tx) => {
      const ids = (await sql<{ id: string }>`select id from public.workspaces where id in (${a.id}, ${b.id})`.execute(tx)).rows.map((r) => r.id);
      const upd = await sql`update public.workspaces set name = 'hijacked' where id = ${b.id}`.execute(tx);
      return { ids, updated: Number(upd.numAffectedRows ?? 0) };
    });
    expect(seen).toEqual({ ids: [a.id], updated: 0 });
    expect((await adminSql<{ name: string }>(`select name from public.workspaces where id = $1`, [b.id]))[0].name).not.toBe('hijacked');
    const entry = { action: 'test.cross', targetType: 'workspace' };
    await expect(db.withPlatformWorker(c, a.id, 'platform_admin', (tx) => audit.writeBoth(tx, c, b.id, entry))).rejects.toThrow(/not a platform worker transaction/);
    await expect(db.withPlatform(c, (tx) => audit.writeBoth(tx, c, a.id, entry))).rejects.toThrow(/not a platform worker transaction/);
    await expect(db.withPlatformWorker(c, a.id, 'platform_admin', (tx) => audit.writeBoth(tx, c, a.id, entry))).resolves.toEqual(expect.any(String));
  });

  test('write (platform row only) by a viewer is refused by the helper itself; a non-member cannot write non-denied rows', async () => {
    await expect(
      db.withPlatform(ctx('alice'), (tx) => audit.write(tx, ctx('alice'), { action: 'test.nope', targetType: 'workspace' })),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('[security] platform permission gates', () => {
  let t: TestApp;
  let before: { platformRows: number; workspaceRows: number; statuses: string };
  const effects = async (): Promise<typeof before> => ({
    // every non-denied platform audit row, every workspace-side platform row, and every workspace status: a refused call changes none
    platformRows: (await adminSql<{ n: number }>(`select count(*)::int as n from public.platform_audit_log where action not like 'denied.platform.%'`))[0].n,
    workspaceRows: (await adminSql<{ n: number }>(`select count(*)::int as n from public.audit_log where action like 'platform.%'`))[0].n,
    statuses: JSON.stringify(await adminSql(`select id, status, purge_after from public.workspaces order by id`)),
  });
  beforeAll(async () => {
    t = await createTestApp({ imports: [PlatformProbeModule] });
    before = await effects();
  });
  afterAll(async () => t?.close());

  test('PLATFORM_GATE_CASES equals the registered /v1/platform routes (minus GET /v1/platform/me, GET /v1/platform/deployment and the probes)', () => {
    const registered = t.app
      .get(PlatformModule, { strict: false })
      .routes()
      .filter((r) => isPlatformPath(r.path) && !r.path.startsWith('/v1/platform/_probe/') && !(r.method === 'get' && (r.path === '/v1/platform/me' || r.path === '/v1/platform/deployment')))
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(registered.length).toBeGreaterThan(20);
    expect(PLATFORM_GATE_CASES.map((c) => `${c.method} ${c.template}`).sort()).toEqual(registered);
  });

  test('every row names the permission its route declares', () => {
    const declared = new Map(
      t.app
        .get(PlatformModule, { strict: false })
        .routes()
        .map((r) => [`${r.method} ${r.path}`, r.meta.platform] as const),
    );
    for (const c of PLATFORM_GATE_CASES) expect(declared.get(`${c.method} ${c.template}`)).toMatchObject({ permission: c.permission, action: c.action });
  });

  test.each(PLATFORM_GATE_CASES)('$method $template: 401 without a token', async (c) => {
    expect((await http()[c.method](c.path()).send(c.body ?? {})).status).toBe(401);
  });

  test.each(PLATFORM_GATE_CASES)('$method $template: 403 not_platform_member for a workspace owner', async (c) => {
    const r = await as('alice')[c.method](c.path()).send(c.body ?? {});
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('not_platform_member');
  });

  test.each(PLATFORM_GATE_CASES.filter((c) => c.permission !== 'view_platform'))('$method $template: 403 missing_permission for a viewer', async (c) => {
    const r = await as('vera')[c.method](c.path()).send(c.body ?? {});
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: c.permission } });
  });

  test.each(PLATFORM_GATE_CASES.filter((c) => PLATFORM_PERMISSION_MIN_ROLE[c.permission] === 'platform_owner'))(
    '$method $template: 403 missing_permission for a platform admin',
    async (c) => {
      const r = await as('quinn')[c.method](c.path()).send(c.body ?? {});
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: c.permission } });
    },
  );

  test('every refusal happened before any effect: no success audit row, no workspace row, no status change', async () => {
    expect(await effects()).toEqual(before);
  });
});
