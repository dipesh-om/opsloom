// Track K Task 10: `effectiveAccess` / `accessFor` / `rowMatches` / `assertRow` / `my-access` over a real table
// (the interim generated-table factory) in a fresh workspace, matching the plan's matrix (alice owner, bob admin,
// carol member, dave member+clerk, erin member+approver). `GET .../rows/:rowId` and other A endpoints don't exist
// yet on this branch (Track A hasn't merged), so the caching and per-row checks are pinned directly against
// `AccessService` (03-interface-resolutions.md "Track K notes": "K pins the same behaviour at the service level").
import { randomUUID } from 'node:crypto';
import type { JsonLogic, ResolvedAccess, TableAction, TableMeta } from '@wb/types';
import { uuidv7 } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { addRole, defineAttr, dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

const CREATED_BY_ME: JsonLogic = { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] };
const MY_REGION: JsonLogic = { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] };

describe('[access] table access matrix', () => {
  let t: TestApp;
  let db: DbService;
  let accessService: AccessService;
  let ws: string;
  let orders: TableMeta;
  let rowsCreatedBy: Record<'alice' | 'dave', string[]>;
  let anyRow: string;

  const ctxFor = async (user: SeedUser): Promise<TenantContext> => {
    const [m] = await adminSql<{ role: string; role_keys: string[]; attributes: unknown }>(
      `select role, role_keys, attributes from public.workspace_members where workspace_id = $1 and user_id = $2`,
      [ws, SEED.users[user]],
    );
    if (!m) throw new Error(`ctxFor: ${user} is not a member of ${ws}`);
    return {
      workspaceId: ws,
      actor: { kind: 'user', userId: SEED.users[user], roles: [m.role, ...m.role_keys], attributes: (m.attributes as Record<string, unknown>) ?? {} },
      requestId: `test-${randomUUID()}`,
    };
  };

  const accessOf = (user: SeedUser): Promise<ResolvedAccess> => accessService.accessFor(ws, { userId: SEED.users[user] }, orders.table.id);

  const rowMatchesAs = (_user: SeedUser, access: ResolvedAccess, rowId: string, action: TableAction): Promise<boolean> =>
    db.withWorker(ws, `test-row-matches-${randomUUID()}`, (tx) => accessService.rowMatches(tx, access, orders, rowId, action));

  const assertRowAs = async (user: SeedUser, table: TableMeta, rowId: string, action: TableAction): Promise<ResolvedAccess> => {
    const ctx = await ctxFor(user);
    return db.withWorker(ws, `test-assert-row-${randomUUID()}`, (tx) => accessService.assertRow(tx, ctx, table, rowId, action));
  };

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    accessService = t.app.get(AccessService);

    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver']);
    await defineAttr(ws, 'region', 'select', [
      { value: 'south', label: 'South' },
      { value: 'north', label: 'North' },
    ]);
    await adminSql(`update public.workspace_members set attributes = $3::jsonb where workspace_id = $1 and user_id = $2`, [
      ws,
      SEED.users.erin,
      JSON.stringify({ region: 'south' }),
    ]);

    orders = await makeAccessTable(ws, 'orders', { region: 'single_select', amount: 'number' });
    await db.withWorker(ws, 'seed-module-defaults', (tx) =>
      accessService.seedModuleDefaults(tx, { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' }, orders.table.moduleId),
    );
    // clerk's own `view` is unscoped (per the plan); only `create`/`edit` are scoped to created-by-me. Dave (member +
    // clerk) still ends up with an unscoped `view` overall either way (member's default view is unscoped too), but
    // leaving clerk's own view unscoped keeps that true even once a test below overrides `member`'s table grant.
    await setGrant(ws, orders.table.id, 'clerk', ['view', 'create', 'edit'], { create: CREATED_BY_ME, edit: CREATED_BY_ME });
    await setGrant(ws, orders.table.id, 'approver', ['view'], { view: MY_REGION });

    const dave = await insertAccessRows(orders, [{ createdBy: SEED.users.dave, values: { region: 'south' } }, { createdBy: SEED.users.dave }]);
    const alice = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { region: 'north' } }]);
    rowsCreatedBy = { alice, dave };
    anyRow = alice[0];
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each([
    ['alice', ['view', 'create', 'edit', 'delete', 'comment', 'assign', 'export', 'manage']],
    ['bob', ['view', 'create', 'edit', 'delete', 'comment', 'assign', 'export', 'manage']],
    ['carol', ['view', 'comment']],
    ['dave', ['view', 'create', 'edit', 'comment']],
    ['erin', ['view', 'comment']],
  ] as [SeedUser, TableAction[]][])('%s actions', async (user, actions) => {
    const r = await as(user).get(`/v1/tables/${orders.table.id}/my-access`);
    expect(r.status).toBe(200);
    expect([...r.body.actions].sort()).toEqual([...actions].sort());
  });

  test('scopes OR across roles; one unscoped role makes the action unscoped', async () => {
    const d = await accessOf('dave');
    expect(d.rowPredicate.edit).not.toBeNull();
    expect(d.rowPredicate.view).toBeNull(); // member's unscoped view absorbs clerk's created-by-me view scope
  });

  test('table grant overrides the module default for that role only', async () => {
    await setGrant(ws, orders.table.id, 'member', ['view']);
    const r = await as('carol').get(`/v1/tables/${orders.table.id}/my-access`);
    expect(r.body.actions).toEqual(['view']);
  });

  test('rowMatches honours scope, missing rows and other workspaces', async () => {
    const a = await accessOf('dave');
    expect(await rowMatchesAs('dave', a, rowsCreatedBy.dave[0], 'edit')).toBe(true);
    expect(await rowMatchesAs('dave', a, rowsCreatedBy.alice[0], 'edit')).toBe(false);
    expect(await rowMatchesAs('dave', a, uuidv7(), 'view')).toBe(false);
  });

  test('assertRow: not viewable -> not_found; action missing -> forbidden; out of scope -> row_scope', async () => {
    await setGrant(ws, orders.table.id, 'member', []);
    await expect(assertRowAs('carol', orders, anyRow, 'view')).rejects.toMatchObject({ code: 'not_found' });
    await expect(assertRowAs('dave', orders, rowsCreatedBy.dave[0], 'delete')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(assertRowAs('dave', orders, rowsCreatedBy.alice[0], 'edit')).rejects.toMatchObject({ code: 'row_scope' });
  });

  test('assertRow: a row outside the subject\'s view scope is not_found for every action, never row_scope (no existence leak)', async () => {
    // erin (approver, view scoped to her own region) has no unscoped role left on this table (the previous test
    // zeroed `member`'s grant), so her `view` really is scoped: alice's row (region 'north') is outside erin's
    // ('south') view scope. Both an action erin holds (view) and one she doesn't (edit) must answer not_found —
    // never row_scope or forbidden, which would leak that the row exists.
    await expect(assertRowAs('erin', orders, rowsCreatedBy.alice[0], 'view')).rejects.toMatchObject({ code: 'not_found' });
    await expect(assertRowAs('erin', orders, rowsCreatedBy.alice[0], 'edit')).rejects.toMatchObject({ code: 'not_found' });
  });

  test('my-access never contains SQL', async () => {
    const r = await as('dave').get(`/v1/tables/${orders.table.id}/my-access`);
    expect(JSON.stringify(r.body)).not.toMatch(/select|\$1|"r"\./);
  });

  test('effectiveAccess is cached per request, recomputed on the next request', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const spy = jest.spyOn(accessService as any, 'loadGrants');
    const ctx = await ctxFor('dave');
    await accessService.effectiveAccess(ctx, orders.table.id);
    await accessService.effectiveAccess({ ...ctx, requestId: ctx.requestId }, orders.table.id);
    expect(spy).toHaveBeenCalledTimes(2); // no ambient request context here: each direct call recomputes
    spy.mockClear();

    const { runWithRequestContext } = await import('../../src/common/request-context');
    await runWithRequestContext({ requestId: 'req-1', actor: ctx.actor, workspaceId: ws }, async () => {
      await accessService.effectiveAccess(ctx, orders.table.id);
      await accessService.effectiveAccess(ctx, orders.table.id);
    });
    expect(spy).toHaveBeenCalledTimes(1); // same request: cached
    spy.mockClear();

    await runWithRequestContext({ requestId: 'req-2', actor: ctx.actor, workspaceId: ws }, async () => {
      await accessService.effectiveAccess(ctx, orders.table.id);
    });
    expect(spy).toHaveBeenCalledTimes(1); // a new request recomputes
    spy.mockRestore();
  });
});

describe('[access] accessFor(role/user) and non-user actors', () => {
  let t: TestApp;
  let db: DbService;
  let accessService: AccessService;
  let ws: string;
  let orders: TableMeta;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    accessService = t.app.get(AccessService);
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    orders = await makeAccessTable(ws, 'orders', { amount: 'number' });
    await db.withWorker(ws, 'seed-module-defaults', (tx) =>
      accessService.seedModuleDefaults(tx, { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' }, orders.table.moduleId),
    );
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('accessFor({roleKey}) computes as that role, actor.id unbound (null)', async () => {
    const a = await accessService.accessFor(ws, { roleKey: 'member' }, orders.table.id);
    expect(a.actions.sort()).toEqual(['comment', 'view']);
  });

  test('accessFor({userId}) for a suspended member is empty access', async () => {
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    const a = await accessService.accessFor(ws, { userId: SEED.users.carol }, orders.table.id);
    expect(a.actions).toEqual([]);
    expect(Object.values(a.columns).every((l) => l === 'hidden')).toBe(true);
    expect(a.canManage).toBe(false);
  });

  test('accessFor({userId}) for a non-member is empty access', async () => {
    const a = await accessService.accessFor(ws, { userId: uuidv7() }, orders.table.id);
    expect(a.actions).toEqual([]);
  });

  test('non-user actors (workflow/inflow/system) get full access, canManage false', async () => {
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'workflow', userId: null, roles: [], attributes: {} }, requestId: `test-${randomUUID()}` };
    const a = await accessService.effectiveAccess(ctx, orders.table.id);
    expect(a.actions.sort()).toEqual(['assign', 'comment', 'create', 'delete', 'edit', 'export', 'manage', 'view'].sort());
    expect(a.columns.amount).toBe('edit');
    expect(a.columns.row_no).toBe('read');
    expect(a.canManage).toBe(false);
    expect(Object.values(a.rowPredicate).every((p) => p === null)).toBe(true);
  });

  test('owner gets full access, canManage true', async () => {
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: `test-${randomUUID()}` };
    const a = await accessService.effectiveAccess(ctx, orders.table.id);
    expect(a.actions).toHaveLength(8);
    expect(a.canManage).toBe(true);
  });
});

// Task 11: grant-management endpoints (table, column and module access). Its own workspace, roles (`clerk`,
// `approver`, `am` — the last created ad hoc inside the rule 7 test, per the plan) and a two-table module
// (`grants_orders`, `grants_vendors`, alphabetical so `#moduleTables` visits orders before vendors) so the
// cross-table column case and the module-grant-names-the-table case have a second real table to fail against.
describe('[access] grant management', () => {
  let t: TestApp;
  let db: DbService;
  let accessService: AccessService;
  let ws: string;
  let orders: TableMeta;
  let vendors: TableMeta;

  const col = (table: TableMeta, key: string): string => {
    const c = table.columnsByKey.get(key);
    if (!c) throw new Error(`col: no column '${key}' on ${table.table.key}`);
    return c.id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    accessService = t.app.get(AccessService);

    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);

    orders = await makeAccessTable(ws, 'grants_orders', { region: 'single_select', amount: 'number', salary: 'number' });
    vendors = await makeAccessTable(ws, 'grants_vendors', { owner: 'text' }, { moduleId: orders.table.moduleId });

    const systemCtx: TenantContext = { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' };
    await db.withWorker(ws, 'seed-module-defaults', (tx) => accessService.seedModuleDefaults(tx, systemCtx, orders.table.moduleId));
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('PUT table grant validates actions and compiles scopes at save time', async () => {
    const put = (b: object) => as('alice').put(`/v1/tables/${orders.table.id}/access/clerk`).send(b);
    expect((await put({ actions: ['view', 'edit'], scopes: { edit: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } } })).body).toMatchObject({
      roleKey: 'clerk',
      actions: ['view', 'edit'],
    });
    expect((await put({ actions: ['view'], scopes: { view: { some: [] } } })).body).toMatchObject({
      code: 'scope_not_compilable',
      message: expect.stringContaining('some'),
    });
    expect((await put({ actions: ['view'], scopes: { view: { '==': [{ var: 'row.region' }, { var: 'actor.attributes.dept' }] } } })).body.code).toBe('unknown_attribute');
    expect((await put({ actions: ['fly'], scopes: {} })).body.code).toBe('validation_failed');
  });

  test('unknown role key -> unknown_role; a scope for an action not granted -> validation_failed', async () => {
    expect((await as('alice').put(`/v1/tables/${orders.table.id}/access/ghost`).send({ actions: ['view'], scopes: {} })).body.code).toBe('unknown_role');
    expect((await as('alice').put(`/v1/tables/${orders.table.id}/access/clerk`).send({ actions: ['view'], scopes: { edit: true } })).body.code).toBe('validation_failed');
  });

  test('rule 7: non-admin manage_access holder cannot change grants for roles they hold, incl. member', async () => {
    await grantPermissionRole(ws, 'carol', 'am', ['manage_access']);
    for (const rk of ['am', 'member']) {
      expect((await as('carol').put(`/v1/tables/${orders.table.id}/access/${rk}`).send({ actions: ['view', 'edit'], scopes: {} })).body.code).toBe('not_grantable');
    }
    expect(
      (await as('carol').put(`/v1/tables/${orders.table.id}/column-access`).send([{ columnId: col(orders, 'salary'), roleKey: 'member', level: 'edit' }])).body.code,
    ).toBe('not_grantable');
    expect((await as('carol').put(`/v1/tables/${orders.table.id}/access/clerk`).send({ actions: ['view'], scopes: {} })).status).toBe(200);
    expect(await adminSql(`select 1 from audit_log where workspace_id=$1 and action='denied.access.table'`, [ws])).toHaveLength(2);
  });

  test('rule 7 also guards DELETE and module PUT', async () => {
    const del = await as('carol').delete(`/v1/tables/${orders.table.id}/access/am`);
    expect(del.body.code).toBe('not_grantable');
    const putMod = await as('carol').put(`/v1/modules/${orders.table.moduleId}/access/member`).send({ actions: ['view'], scopes: {} });
    expect(putMod.body.code).toBe('not_grantable');
    expect(await adminSql(`select 1 from audit_log where workspace_id=$1 and action='denied.access.table'`, [ws])).toHaveLength(3);
    expect(await adminSql(`select 1 from audit_log where workspace_id=$1 and action='denied.access.module'`, [ws])).toHaveLength(1);
  });

  test('GET access needs manage_access', async () => {
    expect((await as('dave').get(`/v1/tables/${orders.table.id}/access`)).body.code).toBe('missing_permission');
  });

  test('GET access returns grants, column access and inherited module grants', async () =>
    expect((await as('alice').get(`/v1/tables/${orders.table.id}/access`)).body).toMatchObject({
      grants: expect.any(Array),
      columns: expect.any(Array),
      inherited: expect.arrayContaining([expect.objectContaining({ roleKey: 'member' })]),
    }));

  test('column-access null resets to inherit; unknown column in another table -> validation_failed', async () => {
    await as('alice').put(`/v1/tables/${orders.table.id}/column-access`).send([{ columnId: col(orders, 'salary'), roleKey: 'member', level: null }]);
    expect((await as('alice').get(`/v1/tables/${orders.table.id}/access`)).body.columns.filter((c: { roleKey: string }) => c.roleKey === 'member')).toEqual([]);
    expect(
      (await as('alice').put(`/v1/tables/${orders.table.id}/column-access`).send([{ columnId: col(vendors, 'owner'), roleKey: 'member', level: 'read' }])).body.code,
    ).toBe('validation_failed');
  });

  test('audit rows carry before/after', async () => {
    await as('alice').put(`/v1/tables/${orders.table.id}/access/approver`).send({ actions: ['view'], scopes: {} });
    await as('alice').put(`/v1/tables/${orders.table.id}/access/approver`).send({ actions: ['view', 'comment'], scopes: {} });
    const rows = await adminSql<{ data: { before: { actions: string[] } | null; after: { actions: string[] } } }>(
      `select data from audit_log where workspace_id=$1 and action='access.table' and target_id=$2 and data->>'roleKey'='approver' order by created_at`,
      [ws, orders.table.id],
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0].data.before).toBeNull();
    expect(rows[0].data.after.actions).toEqual(['view']);
    expect(rows[1].data.before?.actions).toEqual(['view']);
    expect(rows[1].data.after.actions.slice().sort()).toEqual(['comment', 'view']);
  });

  test('actions: [] stores an explicit empty grant, listed with actions []', async () => {
    const put = await as('alice').put(`/v1/tables/${orders.table.id}/access/approver`).send({ actions: [], scopes: {} });
    expect(put.status).toBe(200);
    expect(put.body.actions).toEqual([]);
    const r = await as('alice').get(`/v1/tables/${orders.table.id}/access`);
    expect(r.body.grants.filter((g: { roleKey: string }) => g.roleKey === 'approver')).toEqual([expect.objectContaining({ roleKey: 'approver', actions: [], scopes: {} })]);
    // a second save of the same empty grant is idempotent: one row, no error
    expect((await as('alice').put(`/v1/tables/${orders.table.id}/access/approver`).send({ actions: [], scopes: {} })).status).toBe(200);
    const rows = await adminSql<{ n: string }>(`select count(*) n from table_access where workspace_id=$1 and table_id=$2 and role_key='approver'`, [ws, orders.table.id]);
    expect(Number(rows[0].n)).toBe(1);
  });

  test('[security] an explicit empty table grant turns the module default off for that role (fail closed)', async () => {
    expect((await as('carol').get(`/v1/tables/${orders.table.id}/my-access`)).body.actions.length).toBeGreaterThan(0); // member: the module default shows through
    expect((await as('alice').put(`/v1/tables/${orders.table.id}/access/member`).send({ actions: [], scopes: {} })).status).toBe(200);
    expect((await as('carol').get(`/v1/tables/${orders.table.id}/my-access`)).body.actions).toEqual([]);
    // other tables of the module still inherit
    expect((await as('carol').get(`/v1/tables/${vendors.table.id}/my-access`)).body.actions.length).toBeGreaterThan(0);
    // DELETE is the way back to the module default
    expect((await as('alice').delete(`/v1/tables/${orders.table.id}/access/member`)).status).toBe(204);
    expect((await as('carol').get(`/v1/tables/${orders.table.id}/my-access`)).body.actions.slice().sort()).toEqual(['comment', 'view']);
  });

  test('narrowing a grant to empty is audited with before and after', async () => {
    await as('alice').put(`/v1/tables/${orders.table.id}/access/approver`).send({ actions: ['view'], scopes: {} });
    await as('alice').put(`/v1/tables/${orders.table.id}/access/approver`).send({ actions: [], scopes: {} });
    const rows = await adminSql<{ data: { before: { actions: string[] } | null; after: { actions: string[] } | null } }>(
      `select data from audit_log where workspace_id=$1 and action='access.table' and target_id=$2 and data->>'roleKey'='approver' order by created_at`,
      [ws, orders.table.id],
    );
    const last = rows[rows.length - 1].data;
    expect(last.before?.actions).toEqual(['view']);
    expect(last.after?.actions).toEqual([]);
  });

  test('DELETE grant falls back to the module default', async () => {
    await as('alice').put(`/v1/tables/${orders.table.id}/access/member`).send({ actions: ['view'], scopes: {} });
    expect((await as('carol').get(`/v1/tables/${orders.table.id}/my-access`)).body.actions.slice().sort()).toEqual(['view']);
    const del = await as('alice').delete(`/v1/tables/${orders.table.id}/access/member`);
    expect(del.status).toBe(204);
    expect((await as('carol').get(`/v1/tables/${orders.table.id}/my-access`)).body.actions.slice().sort()).toEqual(['comment', 'view']);
  });

  test('module grant applies to every table without its own grant', async () => {
    await as('alice').put(`/v1/modules/${orders.table.moduleId}/access/approver`).send({ actions: ['view', 'export'], scopes: {} });
    expect((await as('erin').get(`/v1/tables/${vendors.table.id}/my-access`)).body.actions).toContain('export');
  });

  test('GET module access lists every role grant on the module', async () =>
    expect((await as('alice').get(`/v1/modules/${orders.table.moduleId}/access`)).body).toEqual(
      expect.arrayContaining([expect.objectContaining({ roleKey: 'approver', actions: expect.arrayContaining(['view', 'export']) })]),
    ));

  test('module PUT with an invalid scope names the table', async () => {
    const r = await as('alice')
      .put(`/v1/modules/${orders.table.moduleId}/access/clerk`)
      .send({ actions: ['view'], scopes: { view: { '==': [{ var: 'row.salary' }, 100] } } });
    expect(r.body.code).toBe('scope_not_compilable');
    expect(r.body.message).toEqual(expect.stringContaining(vendors.table.key));
  });
});
