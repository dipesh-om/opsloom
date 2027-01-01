// Track K Task 13: explain and view-as (spec §5.5 explain, §5.6 "View as", §8 access_explain "view-as =
// enforcement"). `explain(u).access` must equal what `u` gets from `GET .../my-access` (minus `scoped`); row
// reasons must match `rowMatches`/`assertRow` at the service level (A's `GET .../rows/:rowId` doesn't exist on this
// branch yet — 03-interface-resolutions.md "Track K notes": "K pins the same behaviour at the service level", HTTP
// parity is a `test.todo`).
import { randomUUID } from 'node:crypto';
import type { TableMeta } from '@wb/types';
import { uuidv7 } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { addRole, defineAttr, dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

interface ReasonDTO {
  subject: 'action' | 'column' | 'transition';
  key: string;
  allowed: boolean;
  because: string;
}

const CREATED_BY_ME = { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] };

describe('[access] explain and view-as', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let rowsCreatedBy: Record<'alice' | 'dave', string[]>;

  const reasonsOf = async (rowId: string | undefined, as_: object): Promise<ReasonDTO[]> => {
    const r = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ ...(rowId ? { rowId } : {}), as: as_ });
    expect(r.status).toBe(200);
    return r.body.reasons;
  };

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const accessService = t.app.get(AccessService);

    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver']);
    await defineAttr(ws, 'region', 'select', [
      { value: 'south', label: 'South' },
      { value: 'north', label: 'North' },
    ]);

    orders = await makeAccessTable(ws, 'orders', { region: 'single_select', amount: 'number', salary: 'number' });
    await db.withWorker(ws, 'seed-module-defaults', (tx) =>
      accessService.seedModuleDefaults(tx, { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' }, orders.table.moduleId),
    );
    await setGrant(ws, orders.table.id, 'clerk', ['view', 'create', 'edit'], { create: CREATED_BY_ME, edit: CREATED_BY_ME });
    await setGrant(ws, orders.table.id, 'approver', ['view'], {});

    const dave = await insertAccessRows(orders, [{ createdBy: SEED.users.dave, values: { region: 'south' } }]);
    const alice = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { region: 'north' } }]);
    rowsCreatedBy = { alice, dave };
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each(['alice', 'bob', 'carol', 'dave', 'erin'] as const)('explain(%s).access equals what %s gets from my-access', async (u) => {
    const ex = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { userId: SEED.users[u] } });
    expect(ex.status).toBe(200);
    const mine = await as(u).get(`/v1/tables/${orders.table.id}/my-access`);
    const { scoped: _scoped, ...eff } = mine.body;
    expect(ex.body.access).toEqual(eff);
  });

  test.each([
    { user: 'dave' as SeedUser, rowName: 'own row (in scope)', rowId: () => rowsCreatedBy.dave[0] },
    { user: 'alice' as SeedUser, rowName: 'owner sees any row', rowId: () => rowsCreatedBy.alice[0] },
    { user: 'carol' as SeedUser, rowName: 'missing row', rowId: () => uuidv7() },
  ])('with a rowId the view reason matches rowMatches/assertRow for $user on $rowName', async ({ user, rowId }) => {
    const id = rowId();
    const ex = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ rowId: id, as: { userId: SEED.users[user] } });
    expect(ex.status).toBe(200);

    const accessService = t.app.get(AccessService);
    const db = t.app.get(DbService);
    const [m] = await adminSql<{ role: string; role_keys: string[]; attributes: unknown }>(
      `select role, role_keys, attributes from public.workspace_members where workspace_id = $1 and user_id = $2`,
      [ws, SEED.users[user]],
    );
    const ctx: TenantContext = {
      workspaceId: ws,
      actor: { kind: 'user', userId: SEED.users[user], roles: [m.role, ...m.role_keys], attributes: (m.attributes as Record<string, unknown>) ?? {} },
      requestId: `test-${randomUUID()}`,
    };
    const access = await accessService.effectiveAccess(ctx, orders.table.id);
    const viewOk = await db.withWorker(ws, `test-parity-${randomUUID()}`, (tx) => accessService.rowMatches(tx, access, orders, id, 'view'));

    const viewReason = (ex.body.reasons as ReasonDTO[]).find((r) => r.subject === 'action' && r.key === 'view');
    expect(viewReason?.allowed).toBe(viewOk);
  });

  // Pending A's `GET /v1/tables/:id/rows/:rowId` (03-interface-resolutions.md "Track K notes", Task 13).
  test.todo('with a rowId the view reason matches GET row status (pending A rows endpoints)');

  test('role subject: dave-like clerk edit', async () => {
    const reasons = await reasonsOf(undefined, { roleKey: 'clerk' });
    expect(reasons).toContainEqual({ subject: 'action', key: 'edit', allowed: true, because: 'granted by role clerk (table grant)' });
  });

  test('base role keeps a column readable and says so (Review Focus 5)', async () => {
    await setColumnLevel(ws, orders.table.id, 'salary', 'clerk', 'hidden');
    const reasons = await reasonsOf(undefined, { userId: SEED.users.dave });
    expect(reasons).toContainEqual({ subject: 'column', key: 'salary', allowed: true, because: 'readable via role member' });
  });

  test('owner: attribution text is consistent ("table grant" stand-in, no real grant row)', async () => {
    const reasons = await reasonsOf(undefined, { roleKey: 'owner' });
    expect(reasons).toContainEqual({ subject: 'action', key: 'view', allowed: true, because: 'granted by role owner (table grant)' });
    expect(reasons).toContainEqual({ subject: 'column', key: 'amount', allowed: true, because: 'editable via role owner' });
  });

  test('approver (view only) reads a column via itself; edit is granted by no role', async () => {
    const reasons = await reasonsOf(undefined, { roleKey: 'approver' });
    expect(reasons).toContainEqual({ subject: 'column', key: 'amount', allowed: true, because: 'readable via role approver' });
    expect(reasons).toContainEqual({ subject: 'action', key: 'edit', allowed: false, because: 'no role grants edit' });
  });

  test('a role with no grant at all sees every column hidden and every action ungranted', async () => {
    await addRole(ws, 'ghostly', []);
    const reasons = await reasonsOf(undefined, { roleKey: 'ghostly' });
    expect(reasons).toContainEqual({ subject: 'column', key: 'amount', allowed: false, because: 'hidden for every role' });
    expect(reasons).toContainEqual({ subject: 'action', key: 'view', allowed: false, because: 'no role grants view' });
  });

  test('needs manage_access; an unknown role and a subject outside the workspace both answer distinct errors', async () => {
    expect((await as('carol').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { roleKey: 'clerk' } })).body.code).toBe('missing_permission');
    expect((await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { userId: SEED.users.zed } })).body.code).toBe('not_found');
    expect((await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { roleKey: 'ghost' } })).body.code).toBe('unknown_role');
  });

  test('a suspended member is not_found, just like a non-member', async () => {
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    try {
      expect((await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { userId: SEED.users.carol } })).body.code).toBe('not_found');
    } finally {
      await adminSql(`update public.workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    }
  });

  test('explain is not audited', async () => {
    const before = await adminSql(`select count(*)::int as n from audit_log where workspace_id = $1`, [ws]);
    await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { roleKey: 'member' } });
    const after = await adminSql<{ n: number }>(`select count(*)::int as n from audit_log where workspace_id = $1`, [ws]);
    expect(after[0].n).toBe((before[0] as { n: number }).n);
  });
});

describe('[access] explain: locked columns and transitions', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let workflowId: string;

  const col = (table: TableMeta, key: string): string => {
    const c = table.columnsByKey.get(key);
    if (!c) throw new Error(`col: no column '${key}' on ${table.table.key}`);
    return c.id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const accessService = t.app.get(AccessService);

    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await setRoleKeys(ws, 'dave', ['clerk']);

    orders = await makeAccessTable(ws, 'orders', { stage: 'status', amount: 'number' });
    await db.withWorker(ws, 'seed-module-defaults', (tx) =>
      accessService.seedModuleDefaults(tx, { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' }, orders.table.moduleId),
    );
    await setGrant(ws, orders.table.id, 'member', ['view', 'edit'], {});

    const wf = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'locked'],
      transitions: [{ key: 'advance', allowedRoles: ['member'], from: 'draft', to: 'locked' }],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    workflowId = wf.id;
    orders = await db.withWorker(ws, 'reload-orders', (tx) => loadTableMeta(tx, orders.table.id));

    await as('alice')
      .put(`/v1/workflows/${wf.id}/state-locks`)
      .send([{ stateKey: 'locked', columnId: col(orders, 'amount'), level: 'hidden' }]);
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a locked column reports "locked in state <state>", overriding the base level', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.dave, values: { stage: 'locked', amount: 5 } }]);
    const ex = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ rowId, as: { userId: SEED.users.dave } });
    expect(ex.status).toBe(200);
    expect(ex.body.reasons).toContainEqual({ subject: 'column', key: 'amount', allowed: false, because: 'locked in state locked' });
  });

  test('a row still in the unlocked state is not affected by the lock', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.dave, values: { stage: 'draft', amount: 5 } }]);
    const ex = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ rowId, as: { userId: SEED.users.dave } });
    expect(ex.body.reasons).toContainEqual({ subject: 'column', key: 'amount', allowed: true, because: 'editable via role member' });
  });

  test('canManage bypasses the lock (owner)', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { stage: 'locked', amount: 5 } }]);
    const ex = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ rowId, as: { roleKey: 'owner' } });
    expect(ex.body.reasons).toContainEqual({ subject: 'column', key: 'amount', allowed: true, because: 'editable via role owner' });
  });

  test('transition reasons: allowed role names itself, others get "no role may fire it"', async () => {
    const member = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { roleKey: 'member' } });
    expect(member.body.reasons).toContainEqual({ subject: 'transition', key: 'advance', allowed: true, because: 'role member may fire it' });

    const clerk = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { roleKey: 'clerk' } });
    expect(clerk.body.reasons).toContainEqual({ subject: 'transition', key: 'advance', allowed: false, because: 'no role may fire it' });
  });

  test('transitions of another workflow do not leak into this table\'s explain', async () => {
    const otherWf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'unrelated', allowedRoles: ['member'] }] });
    const r = await as('alice').post(`/v1/tables/${orders.table.id}/explain`).send({ as: { roleKey: 'member' } });
    expect((r.body.reasons as ReasonDTO[]).some((x) => x.key === 'unrelated')).toBe(false);
    expect(otherWf.id).not.toBe(workflowId);
  });
});
