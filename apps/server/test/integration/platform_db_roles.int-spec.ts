import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dataSchemaOf, dropAccessGrants, dropCreatedWorkspaces, makeAccessGrant, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { roleName } from '../../src/modules/platform/db-roles.logic';

// Track X2 (D7): per-workspace database roles. The role of a workspace is provisioned with its schema, holds wb_app's
// privileges on that schema's objects and nothing anywhere else; the console reads, checks and repairs it.

const REASON = 'db role integration check';
const path = (ws: string, verb = ''): string => `/v1/platform/db-roles/${ws}${verb ? `/${verb}` : ''}`;
const n = async (q: string, p: unknown[] = []): Promise<number> => (await adminSql<{ n: number }>(q, p))[0].n;

/** The privileges `role` holds on every relation of `schema`, as `table:privilege` strings (catalog view, superuser). */
const grantsOn = async (role: string, schema: string): Promise<string[]> =>
  (await adminSql<{ g: string }>(`select table_name || ':' || privilege_type as g from information_schema.role_table_grants where grantee = $1 and table_schema = $2 order by 1`, [role, schema])).map((r) => r.g);
/** Relation grants outside any data_ schema, plus usage on data_ schemas other than `own`. */
const heldAnywhere = async (role: string, own: string): Promise<number> =>
  n(
    `select (select count(*) from information_schema.role_table_grants where grantee = $1 and table_schema not like 'data\\_%')::int
          + (select count(*) from pg_namespace where has_schema_privilege($1, oid, 'usage') and nspname like 'data\\_%' and nspname <> $2)::int as n`,
    [role, own],
  );

describe('[platform-admin] per-workspace database roles', () => {
  let t: TestApp;
  let a: string;
  let b: string;
  let ra: string;
  let rb: string;
  let sa: string;
  let sb: string;

  beforeAll(async () => {
    t = await createTestApp();
    a = (await makeWorkspace('alice')).id;
    b = (await makeWorkspace('zed')).id;
    await makeTable(a, 'alice', 'cars');
    await makeTable(b, 'zed', 'boats');
    ra = roleName(a);
    rb = roleName(b);
    sa = dataSchemaOf(a);
    sb = dataSchemaOf(b);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  test('provisioning: the role is NOLOGIN, with usage and wb_app\'s table privileges on its own schema, and nothing else', async () => {
    const [r] = await adminSql<{ rolcanlogin: boolean; rolsuper: boolean; rolcreaterole: boolean; rolbypassrls: boolean }>(`select rolcanlogin, rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1`, [ra]);
    expect(r).toEqual({ rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolbypassrls: false });
    expect(await grantsOn(ra, sa)).toEqual(expect.arrayContaining([expect.stringMatching(/:INSERT$/), expect.stringMatching(/:SELECT$/), expect.stringMatching(/:UPDATE$/)]));
    expect((await grantsOn(ra, sa)).some((g) => /:(DELETE|TRUNCATE|REFERENCES|TRIGGER)$/.test(g))).toBe(false);
    expect((await adminSql<{ ok: boolean }>(`select has_schema_privilege($1, $2, 'usage') as ok`, [ra, sa]))[0].ok).toBe(true);
    // isolation: the role of A reaches nothing of B, and B's role nothing of A
    expect((await adminSql<{ ok: boolean }>(`select has_schema_privilege($1, $2, 'usage') as ok`, [ra, sb]))[0].ok).toBe(false);
    expect(await grantsOn(ra, sb)).toEqual([]);
    expect(await grantsOn(rb, sa)).toEqual([]);
    expect(await heldAnywhere(ra, sa)).toBe(0);
  });

  test('gate: a platform viewer reads but cannot act; a workspace owner is no platform member', async () => {
    expect((await as('vera').get(path(a))).status).toBe(200);
    expect((await as('vera').post(path(a, 'check')).send({ reason: REASON })).body.code).toBe('missing_permission');
    expect((await as('vera').post(path(a, 'resync')).send({ reason: REASON })).body.code).toBe('missing_permission');
    expect((await as('alice').get(path(a))).body.code).toBe('not_platform_member');
    expect((await as('alice').post(path(a, 'resync')).send({ reason: REASON })).body.code).toBe('not_platform_member');
  });

  test('a reason is required on every action; recreate-role also needs the typed role name', async () => {
    for (const verb of ['check', 'resync', 'recreate-role']) expect((await as('quinn').post(path(a, verb)).send({})).status).toBe(422);
    expect((await as('quinn').post(path(a, 'recreate-role')).send({ reason: REASON })).status).toBe(422);
    const wrong = await as('quinn').post(path(a, 'recreate-role')).send({ reason: REASON, confirmRole: rb });
    expect(wrong.status).toBe(400);
    expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.db_roles.recreated'`, [a])).toBe(0);
  });

  test('detail and check of a healthy workspace; a check is audited on both sides and changes nothing', async () => {
    const d = await as('quinn').get(path(a));
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ workspaceId: a, roleName: ra, schemaName: sa, status: 'healthy', problems: [] });
    expect(d.body.grants.length).toBeGreaterThan(0);
    expect(d.body.grants.every((g: { ok: boolean }) => g.ok)).toBe(true);
    const before = await grantsOn(ra, sa);
    const c = await as('quinn').post(path(a, 'check')).send({ reason: REASON });
    expect(c.status).toBe(200);
    expect(c.body.changed).toEqual([]);
    expect(c.body.health.status).toBe('healthy');
    expect(c.body.health.checkedAt).not.toBeNull();
    expect(await grantsOn(ra, sa)).toEqual(before);
    expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.db_roles.checked' and reason = $2`, [a, REASON])).toBe(1);
    expect(await n(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.db_roles.checked'`, [a])).toBe(1);
  });

  test('a revoked grant is detected, listed as unhealthy, and resync restores exactly it', async () => {
    const [{ rel }] = await adminSql<{ rel: string }>(`select c.relname as rel from pg_class c where c.relnamespace = $1::regnamespace and c.relkind = 'r' limit 1`, [sa]);
    const before = await grantsOn(ra, sa);
    await adminSql(`revoke select on ${sa}."${rel}" from ${ra}`);
    const c = await as('quinn').post(path(a, 'check')).send({ reason: REASON });
    expect(c.body.health.status).toBe('drifted');
    expect(c.body.health.problems).toEqual([expect.objectContaining({ kind: 'table_not_granted' })]);
    const list = await as('quinn').get('/v1/platform/db-roles?status=unhealthy');
    expect(list.body.items.map((x: { workspaceId: string }) => x.workspaceId)).toContain(a);
    expect(list.body.items.map((x: { workspaceId: string }) => x.workspaceId)).not.toContain(b);
    const r = await as('quinn').post(path(a, 'resync')).send({ reason: REASON });
    expect(r.status).toBe(200);
    expect(r.body.health.status).toBe('healthy');
    expect(r.body.health.repairedAt).not.toBeNull();
    expect(r.body.changed.length).toBeGreaterThan(0);
    expect(await grantsOn(ra, sa)).toEqual(before);
    expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.db_roles.resynced'`, [a])).toBe(1);
    expect(await n(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'platform.db_roles.resynced'`, [a])).toBe(1);
  });

  test('a stray grant on another workspace\'s schema is found and revoked; the other workspace\'s own role is untouched', async () => {
    const [{ rel }] = await adminSql<{ rel: string }>(`select c.relname as rel from pg_class c where c.relnamespace = $1::regnamespace and c.relkind = 'r' limit 1`, [sb]);
    const bBefore = await grantsOn(rb, sb);
    await adminSql(`grant usage on schema ${sb} to ${ra}`);
    await adminSql(`grant select on ${sb}."${rel}" to ${ra}`);
    const c = await as('quinn').post(path(a, 'check')).send({ reason: REASON });
    expect(c.body.health.status).toBe('drifted');
    expect(c.body.health.problems.map((p: { kind: string }) => p.kind)).toContain('foreign_grant');
    const r = await as('quinn').post(path(a, 'resync')).send({ reason: REASON });
    expect(r.body.health.status).toBe('healthy');
    expect(await grantsOn(ra, sb)).toEqual([]);
    expect((await adminSql<{ ok: boolean }>(`select has_schema_privilege($1, $2, 'usage') as ok`, [ra, sb]))[0].ok).toBe(false);
    expect(await grantsOn(rb, sb)).toEqual(bBefore);
    // repairing A never wrote anything for B
    expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action like 'platform.db_roles.%'`, [b])).toBe(0);
  });

  test('a login flag on the role is reported and repaired', async () => {
    await adminSql(`alter role ${ra} login`);
    expect((await as('quinn').post(path(a, 'check')).send({ reason: REASON })).body.health.status).toBe('drifted');
    expect((await as('quinn').post(path(a, 'resync')).send({ reason: REASON })).body.health.status).toBe('healthy');
    expect((await adminSql<{ rolcanlogin: boolean }>(`select rolcanlogin from pg_roles where rolname = $1`, [ra]))[0].rolcanlogin).toBe(false);
  });

  test('a dropped role: check says missing_role, resync refuses (409), recreate-role with the typed name restores it', async () => {
    const before = await grantsOn(ra, sa);
    await adminSql(`drop owned by ${ra}`);
    await adminSql(`drop role ${ra}`);
    const c = await as('quinn').post(path(a, 'check')).send({ reason: REASON });
    expect(c.body.health.status).toBe('missing_role');
    expect((await as('quinn').get(path(a))).body.status).toBe('missing_role');
    const s = await as('quinn').post(path(a, 'resync')).send({ reason: REASON });
    expect(s.status).toBe(409);
    const r = await as('quinn').post(path(a, 'recreate-role')).send({ reason: REASON, confirmRole: ra });
    expect(r.status).toBe(200);
    expect(r.body.health.status).toBe('healthy');
    expect(r.body.changed[0]).toBe(`create role ${ra}`);
    expect(await grantsOn(ra, sa)).toEqual(before);
    expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.db_roles.recreated'`, [a])).toBe(1);
  });

  test('the hourly check: the fan-out message is handled, a changed status is audited with no actor, an unchanged one is not', async () => {
    const [{ rel }] = await adminSql<{ rel: string }>(`select c.relname as rel from pg_class c where c.relnamespace = $1::regnamespace and c.relkind = 'r' limit 1`, [sb]);
    await adminSql(`revoke insert on ${sb}."${rel}" from ${rb}`);
    await adminSql(`delete from public.platform_ticks where key like 'db_roles.check:%'`);
    await adminSql(`select private.db_role_check_run()`);
    await drainQueue('wb_platform', { ignoreDelay: true });
    const row = (await adminSql<{ status: string }>(`select status from public.workspace_db_role_health where workspace_id = $1`, [b]))[0];
    expect(row.status).toBe('drifted');
    expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.db_roles.checked' and actor_id is null`, [b])).toBe(1);
    // again, next hour: the same status writes no audit row
    await adminSql(`delete from public.platform_ticks where key like 'db_roles.check:%'`);
    await adminSql(`select private.db_role_check_run()`);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await n(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.db_roles.checked' and actor_id is null`, [b])).toBe(1);
    expect(await n(`select count(*)::int as n from public.workspace_db_role_health where status in ('drifted', 'missing_role', 'error')`)).toBeGreaterThanOrEqual(1);
    expect((await as('pat').post(path(b, 'resync')).send({ reason: REASON })).body.health.status).toBe('healthy');
  });

  test('an unknown workspace is 404; a non-uuid id is 422', async () => {
    expect((await as('quinn').get(path('0192f0aa-0000-7000-8000-00000000dead'))).status).toBe(404);
    expect((await as('quinn').post(path('0192f0aa-0000-7000-8000-00000000dead', 'resync')).send({ reason: REASON })).status).toBe(404);
    expect((await as('quinn').get(path('nope'))).status).toBe(422);
  });

  test('[security] the typed role name and the body are validated, never executed: injection attempts change nothing', async () => {
    const before = await grantsOn(ra, sa);
    const auditBefore = await n(`select count(*)::int as n from public.platform_audit_log where action like 'platform.db_roles.recreated%' and workspace_id in ($1, $2)`, [a, b]);
    const attempts: Array<Record<string, unknown>> = [
      { reason: REASON, confirmRole: `${ra}"; drop role ${rb}; --` },
      { reason: REASON, confirmRole: `${ra}; create role wb_evil login` },
      { reason: REASON, confirmRole: ` ${ra}` },
      { reason: REASON, confirmRole: ra.toUpperCase() },
      { reason: REASON, confirmRole: ra, roleName: 'postgres' },
      { reason: REASON, confirmRole: ra, workspaceId: b, schema: 'public' },
    ];
    for (const body of attempts) {
      const r = await as('quinn').post(path(a, 'recreate-role')).send(body);
      expect([400, 422]).toContain(r.status);
    }
    // the same on the other actions: a body with extra keys is refused
    expect((await as('quinn').post(path(a, 'resync')).send({ reason: REASON, role: rb })).status).toBe(422);
    expect((await as('quinn').post(path(a, 'check')).send({ reason: REASON, schema: sb })).status).toBe(422);
    expect(await adminSql(`select 1 from pg_roles where rolname = 'wb_evil'`)).toEqual([]);
    expect((await adminSql(`select 1 from pg_roles where rolname = $1`, [rb])).length).toBe(1);
    expect(await grantsOn(ra, sa)).toEqual(before);
    expect(await n(`select count(*)::int as n from public.platform_audit_log where action like 'platform.db_roles.recreated%' and workspace_id in ($1, $2)`, [a, b])).toBe(auditBefore);
  });

  test('break-glass: a live grant on a workspace changes neither its role nor what the console shows of it', async () => {
    const roleBefore = await grantsOn(ra, sa);
    const detailBefore = (await as('quinn').get(path(a))).body;
    await makeAccessGrant('quinn', a, { includeHidden: 'approved' });
    try {
      const detail = await as('quinn').get(path(a));
      expect(detail.status).toBe(200);
      // fixed fields only: no row data, no column names beyond the table names of the grants list
      expect(Object.keys(detail.body).sort()).toEqual(Object.keys(detailBefore).sort());
      expect(detail.body.grants).toEqual(detailBefore.grants);
      expect(await grantsOn(ra, sa)).toEqual(roleBefore);
      expect(await heldAnywhere(ra, sa)).toBe(0);
      // a grant on A gives no reach into B's role or schema, and the role is still NOLOGIN
      expect(await grantsOn(rb, sa)).toEqual([]);
      expect((await adminSql<{ rolcanlogin: boolean }>(`select rolcanlogin from pg_roles where rolname = $1`, [ra]))[0].rolcanlogin).toBe(false);
      // a check under the grant leaves the role as it was
      expect((await as('quinn').post(path(a, 'check')).send({ reason: REASON })).body.health.status).toBe('healthy');
      expect(await grantsOn(ra, sa)).toEqual(roleBefore);
    } finally {
      await dropAccessGrants();
    }
  });
});
