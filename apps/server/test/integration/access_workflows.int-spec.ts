// Track K Task 12: workflow access — start rules, per-transition rules and state column locks (spec §5.4, §2.7
// assignees, §5.2 suspension). A purchase-like workflow bound to orders.stage (states draft -> submitted ->
// approved; transitions submit (member) and approve (approver, require_assignee, four_eyes notActorOf submit)),
// exercised directly against `AccessService` (the four Task 12 methods aren't HTTP endpoints — D's engine calls
// them) plus the HTTP grant/state-lock management endpoints this task adds.
import { randomUUID } from 'node:crypto';
import type { JsonLogic, TableMeta } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';
import type { TransitionRef } from '../../src/modules/access/workflow-access.service';
import { createTestApp, type TestApp } from '../support/app';
import { assignAccessRow, insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminClient, adminSql } from '../support/db';
import {
  addRole,
  addRunHistoryEntry,
  colReq,
  defineAttr,
  dropCreatedWorkspaces,
  grantPermissionRole,
  makeForm,
  makeRunningRunRaw,
  makeTable,
  makeWorkflow,
  makeWorkflowFixture,
  makeWorkspace,
  setColumnLevel,
  setGrant,
  setRoleKeys,
  toTableMeta,
  type WorkflowFixture,
} from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';
import type { RunDTO, TypeSchema } from '@wb/types';

describe('[access] workflow access', () => {
  let t: TestApp;
  let db: DbService;
  let accessService: AccessService;
  let ws: string;
  let orders: TableMeta;
  let stageColumnId: string;
  let wf: WorkflowFixture;

  const submit: TransitionRef = { key: 'submit', allowedRoles: ['member'], condition: null, hubScope: null, requireAssignee: false, fourEyes: null };
  const approve: TransitionRef = { key: 'approve', allowedRoles: ['approver'], condition: null, hubScope: null, requireAssignee: true, fourEyes: { notActorOf: 'submit' } };

  const col = (table: TableMeta, key: string): string => {
    const c = table.columnsByKey.get(key);
    if (!c) throw new Error(`col: no column '${key}' on ${table.table.key}`);
    return c.id;
  };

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

  const startAs = async (user: SeedUser, workflowId: string, row: Record<string, unknown> | null, input: Record<string, unknown>) =>
    accessService.startAccess(await ctxFor(user), workflowId, row, input);

  const trAs = async (user: SeedUser, run: Awaited<ReturnType<typeof makeRunningRunRaw>> & { statusColumnId: string }, transition: TransitionRef, row: Record<string, unknown> | null, startedBy: string | null = null) =>
    accessService.transitionAccess(
      await ctxFor(user),
      { id: run.id, workflowId: wf.id, statusColumnId: run.statusColumnId, tableId: orders.table.id, rowId: (row?.id as string) ?? null, startedBy },
      transition,
      row,
    );

  const rightsAs = (user: SeedUser, workflowId: string) => ctxFor(user).then((ctx) => accessService.workflowRights(ctx, workflowId));

  const lockedAs = (user: SeedUser, table: TableMeta, row: { statuses: Record<string, string | null> }) =>
    ctxFor(user).then((ctx) => accessService.lockedColumns(ctx, table, row));

  const makeRun = (stateKey: string, rowId: string) => makeRunningRunRaw(ws, wf, { tableId: orders.table.id, rowId, statusColumnId: stageColumnId, stateKey }).then((r) => ({
    ...r,
    statusColumnId: stageColumnId,
  }));

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    accessService = t.app.get(AccessService);

    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver']);

    orders = await makeAccessTable(ws, 'orders', { stage: 'status', amount: 'number', salary: 'number' });
    stageColumnId = col(orders, 'stage');
    await db.withWorker(ws, 'seed-module-defaults', (tx) =>
      accessService.seedModuleDefaults(
        tx,
        { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' },
        orders.table.moduleId,
      ),
    );
    // member: unscoped view + edit (this file exercises workflow rules, not table row-scope — except the dedicated
    // row_scope test below, which narrows this grant for one assertion and restores it immediately after).
    await setGrant(ws, orders.table.id, 'member', ['view', 'edit'], {});

    wf = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'submitted', 'approved'],
      transitions: [
        { key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'submitted' },
        { key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved', requireAssignee: true, fourEyes: { notActorOf: 'submit' } },
      ],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    // `makeAccessTable`'s TableMeta is a snapshot: `bindTo` above inserted the `table_workflows` row directly via
    // SQL, so `orders.table.workflows` (read by `lockedColumns`) needs a reload to see the binding.
    orders = await db.withWorker(ws, 'reload-orders', (tx) => loadTableMeta(tx, orders.table.id));
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('start rules: can_start per role, start_condition over row/input/actor; startable reflects can_start', async () => {
    const r = await as('alice').put(`/v1/workflows/${wf.id}/access/clerk`).send({
      canStart: true,
      startCondition: { '<': [{ var: 'input.amount' }, 1000] },
      canViewRuns: false,
      canDesign: false,
      canPublish: false,
    });
    expect(r.status).toBe(200);

    expect(await startAs('dave', wf.id, null, { amount: 10 })).toEqual({ ok: true });
    expect(await startAs('dave', wf.id, null, { amount: 5000 })).toMatchObject({ ok: false, code: 'cannot_start' });
    expect(await startAs('carol', wf.id, null, { amount: 10 })).toMatchObject({ ok: false, code: 'cannot_start' });

    const daveAccess = await as('dave').get(`/v1/tables/${orders.table.id}/my-access`);
    expect(daveAccess.body.startable).toContain(wf.id);
    const carolAccess = await as('carol').get(`/v1/tables/${orders.table.id}/my-access`);
    expect(carolAccess.body.startable).not.toContain(wf.id);
  });

  test('owner/admin can start regardless of grants', async () => {
    expect(await startAs('alice', wf.id, null, {})).toEqual({ ok: true });
    expect(await startAs('bob', wf.id, null, {})).toEqual({ ok: true });
  });

  test('transition access: row_scope when the actor lacks edit on the row', async () => {
    await setGrant(ws, orders.table.id, 'member', ['view', 'edit'], { edit: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { stage: 'submitted', amount: 100 } }]);
    const run = await makeRun('submitted', rowId);

    expect(await trAs('dave', run, approve, { id: rowId, amount: 100 })).toMatchObject({ ok: false, code: 'row_scope' });

    await setGrant(ws, orders.table.id, 'member', ['view', 'edit'], {}); // restore unscoped edit for the rest of this file
  });

  test('transition access: not viewable -> not_found', async () => {
    const rowId = randomUUID(); // no physical row with this id
    const run = await makeRun('submitted', rowId);
    expect(await trAs('erin', run, approve, { id: rowId })).toMatchObject({ ok: false, code: 'not_found' });
  });

  test('transition access: a run with only one of tableId/rowId set is malformed -> not_found (fail safe, step 1 is skipped only when both are absent)', async () => {
    const ctx = await ctxFor('carol');
    const onlyTable = { id: randomUUID(), workflowId: wf.id, statusColumnId: stageColumnId, tableId: orders.table.id, rowId: null, startedBy: null };
    expect(await accessService.transitionAccess(ctx, onlyTable, submit, null)).toMatchObject({ ok: false, code: 'not_found' });

    const onlyRow = { id: randomUUID(), workflowId: wf.id, statusColumnId: stageColumnId, tableId: null, rowId: randomUUID(), startedBy: null };
    expect(await accessService.transitionAccess(ctx, onlyRow, submit, null)).toMatchObject({ ok: false, code: 'not_found' });

    // a standalone workflow (neither set) still skips step 1, as before
    const neither = { id: randomUUID(), workflowId: wf.id, statusColumnId: stageColumnId, tableId: null, rowId: null, startedBy: null };
    expect(await accessService.transitionAccess(ctx, neither, submit, null)).toEqual({ ok: true });
  });

  test('submit: allowed for a member in scope (positive path for a plain allowed-roles check)', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.carol, values: { stage: 'draft', amount: 1 } }]);
    const run = await makeRun('draft', rowId);
    expect(await trAs('carol', run, submit, { id: rowId })).toEqual({ ok: true });
  });

  test('transition rules in order: role, condition, assignee, four-eyes', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.erin, values: { stage: 'submitted', amount: 100 } }]);
    const run = await makeRun('submitted', rowId);
    const row = { id: rowId, amount: 100 };

    expect(await trAs('carol', run, approve, row)).toMatchObject({ ok: false, code: 'transition_role' });
    expect(await trAs('erin', run, { ...approve, condition: { '>': [{ var: 'row.amount' }, 1e9] } as JsonLogic }, row)).toMatchObject({
      ok: false,
      code: 'transition_condition',
    });
    expect(await trAs('erin', run, approve, row)).toMatchObject({ ok: false, code: 'not_assignee' });

    await assignAccessRow(ws, orders, rowId, SEED.users.erin, stageColumnId);
    await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.erin });
    expect(await trAs('erin', run, approve, row)).toMatchObject({ ok: false, code: 'four_eyes' });

    await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.dave });
    expect(await trAs('erin', run, approve, row)).toEqual({ ok: true });
  });

  describe('four-eyes fails closed when the named step never ran (SP-REQ-3)', () => {
    const setup = async (): Promise<{ run: Awaited<ReturnType<typeof makeRun>>; row: { id: string; amount: number } }> => {
      const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.erin, values: { stage: 'submitted', amount: 100 } }]);
      const run = await makeRun('submitted', rowId);
      await assignAccessRow(ws, orders, rowId, SEED.users.erin, stageColumnId);
      return { run, row: { id: rowId, amount: 100 } };
    };

    test('refused when "submit" has no history entry in the run; the message names the step, no values', async () => {
      const { run, row } = await setup();
      const r = await trAs('erin', run, approve, row);
      expect(r).toMatchObject({ ok: false, code: 'four_eyes' });
      expect((r as { message: string }).message).toContain('"submit" has not been performed yet');
    });

    test('a history entry for another step does not count', async () => {
      const { run, row } = await setup();
      await addRunHistoryEntry(ws, run.id, { transitionKey: 'something_else', actorId: SEED.users.dave });
      expect(await trAs('erin', run, approve, row)).toMatchObject({ ok: false, code: 'four_eyes' });
    });

    test('passes after another user performed it; the same user is refused', async () => {
      const { run, row } = await setup();
      await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.dave });
      expect(await trAs('erin', run, approve, row)).toEqual({ ok: true });
      expect(await trAs('dave', run, approve, row)).not.toEqual({ ok: true });
      await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.erin });
      expect(await trAs('erin', run, approve, row)).toMatchObject({ ok: false, code: 'four_eyes' });
    });

    test('a system-performed entry (null actor) counts as someone else', async () => {
      const { run, row } = await setup();
      await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: null });
      expect(await trAs('erin', run, approve, row)).toEqual({ ok: true });
    });

    test('the owner is not exempt', async () => {
      const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { stage: 'submitted', amount: 100 } }]);
      const run = await makeRun('submitted', rowId);
      const row = { id: rowId, amount: 100 };
      await assignAccessRow(ws, orders, rowId, SEED.users.alice, stageColumnId);
      expect(await trAs('alice', run, approve, row)).toMatchObject({ ok: false, code: 'four_eyes' });
      await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.alice });
      expect(await trAs('alice', run, approve, row)).toMatchObject({ ok: false, code: 'four_eyes' });
    });
  });

  describe('raiser conditions: row.created_by and run.startedBy (SP-CB-03)', () => {
    const notCreator = { '!=': [{ var: 'row.created_by' }, { var: 'actor.id' }] } as JsonLogic;
    const notCreatorSafe = { and: [{ '!=': [{ var: 'row.created_by' }, null] }, notCreator] } as JsonLogic;
    const notStarterSafe = { and: [{ '!=': [{ var: 'run.startedBy' }, null] }, { '!=': [{ var: 'run.startedBy' }, { var: 'actor.id' }] }] } as JsonLogic;
    const withCond = (condition: JsonLogic): TransitionRef => ({ ...approve, requireAssignee: false, fourEyes: null, condition });

    test('the row creator is refused and another approver passes; the caller cannot pass created_by in', async () => {
      const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.erin, values: { stage: 'submitted', amount: 5 } }]);
      const run = await makeRun('submitted', rowId);
      // the caller's values claim somebody else created the row: ignored, the stored creator wins
      const row = { id: rowId, amount: 5, created_by: SEED.users.dave };
      expect(await trAs('erin', run, withCond(notCreator), row)).toMatchObject({ ok: false, code: 'transition_condition' });
      await setRoleKeys(ws, 'carol', ['approver']);
      expect(await trAs('carol', run, withCond(notCreator), row)).toEqual({ ok: true });
      await setRoleKeys(ws, 'carol', []);
    });

    test('a row with no creator denies under the explicit null guard', async () => {
      const [rowId] = await insertAccessRows(orders, [{ createdBy: null, values: { stage: 'submitted', amount: 5 } }]);
      const run = await makeRun('submitted', rowId);
      expect(await trAs('erin', run, withCond(notCreatorSafe), { id: rowId })).toMatchObject({ ok: false, code: 'transition_condition' });
    });

    test('run.startedBy: the starter is refused, another approver passes, an unknown starter denies under the guard', async () => {
      const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.dave, values: { stage: 'submitted', amount: 5 } }]);
      const run = await makeRun('submitted', rowId);
      const row = { id: rowId };
      expect(await trAs('erin', run, withCond(notStarterSafe), row, SEED.users.erin)).toMatchObject({ ok: false, code: 'transition_condition' });
      expect(await trAs('erin', run, withCond(notStarterSafe), row, SEED.users.dave)).toEqual({ ok: true });
      expect(await trAs('erin', run, withCond(notStarterSafe), row, null)).toMatchObject({ ok: false, code: 'transition_condition' });
    });

    test('a row the actor cannot see is still not_found, whatever the condition says', async () => {
      const run = await makeRun('submitted', randomUUID());
      const res = await accessService.transitionAccess(
        await ctxFor('erin'),
        { id: run.id, workflowId: wf.id, statusColumnId: run.statusColumnId, tableId: orders.table.id, rowId: randomUUID(), startedBy: SEED.users.dave },
        withCond(notCreator),
        null,
      );
      expect(res).toMatchObject({ ok: false, code: 'not_found' });
    });

    test('a transition access condition on row.created_by and run.startedBy can be saved', async () => {
      const wfDraft = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['approver'] }] });
      const condition = { and: [{ '!=': [{ var: 'row.created_by' }, { var: 'actor.id' }] }, { '!=': [{ var: 'run.startedBy' }, { var: 'actor.id' }] }] };
      const body = { allowedRoles: ['approver'], condition, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] };
      const r = await as('alice').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send(body);
      expect(r.status).toBe(200);
      expect(r.body.condition).toEqual(condition);
    });

    test('start condition sees the creator of the row it starts on, and denies when it is unknown', async () => {
      const notMine = { and: [{ '!=': [{ var: 'row.created_by' }, null] }, { '!=': [{ var: 'row.created_by' }, { var: 'actor.id' }] }] };
      const put = (cond: unknown) => as('alice').put(`/v1/workflows/${wf.id}/access/clerk`).send({ canStart: true, startCondition: cond, canViewRuns: false, canDesign: false, canPublish: false });
      expect((await put(notMine)).status).toBe(200);
      const dave = await ctxFor('dave');
      expect(await accessService.startAccess(dave, wf.id, {}, {})).toMatchObject({ ok: false, code: 'cannot_start' });
      expect(await accessService.startAccess(dave, wf.id, {}, {}, SEED.users.dave)).toMatchObject({ ok: false, code: 'cannot_start' });
      expect(await accessService.startAccess(dave, wf.id, {}, {}, SEED.users.erin)).toEqual({ ok: true });
      expect((await put(null)).status).toBe(200);
    });
  });

  test('owner bypasses role and condition, not assignee or four-eyes', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { stage: 'submitted', amount: 1 } }]);
    const run = await makeRun('submitted', rowId);
    const row = { id: rowId, amount: 1 };
    await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.dave }); // four-eyes needs the step to have run (SP-REQ-3)
    const impossible: TransitionRef = { ...approve, condition: { '>': [{ var: 'row.amount' }, 1e9] } };

    // owner: role + condition bypassed, but still needs to be the assignee
    expect(await trAs('alice', run, impossible, row)).toMatchObject({ ok: false, code: 'not_assignee' });

    await assignAccessRow(ws, orders, rowId, SEED.users.alice, stageColumnId);
    expect(await trAs('alice', run, impossible, row)).toEqual({ ok: true });
  });

  test('require_assignee is table-scoped: an assignee of the same-id row in another table does not count', async () => {
    const other = await makeAccessTable(ws, 'orders_twin', { stage: 'status' }, { moduleId: orders.table.moduleId });
    const rowId = randomUUID(); // row ids are unique per physical table only
    await insertAccessRows(orders, [{ id: rowId, createdBy: SEED.users.erin, values: { stage: 'submitted', amount: 7 } }]);
    await insertAccessRows(other, [{ id: rowId, createdBy: SEED.users.erin, values: { stage: 'submitted' } }]);
    const run = await makeRun('submitted', rowId);
    const row = { id: rowId };
    await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.dave }); // four-eyes needs the step to have run (SP-REQ-3)

    await assignAccessRow(ws, other, rowId, SEED.users.erin, stageColumnId); // assigned on the OTHER table's row only
    expect(await trAs('erin', run, approve, row)).toMatchObject({ ok: false, code: 'not_assignee' });

    await assignAccessRow(ws, orders, rowId, SEED.users.erin, stageColumnId);
    expect(await trAs('erin', run, approve, row)).toEqual({ ok: true });
  });

  test('require_assignee ignores a row-level assignee and a suspended one', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.erin, values: { stage: 'submitted', amount: 5 } }]);
    const run = await makeRun('submitted', rowId);
    const row = { id: rowId };
    await addRunHistoryEntry(ws, run.id, { transitionKey: 'submit', actorId: SEED.users.dave }); // four-eyes needs the step to have run (SP-REQ-3)

    await assignAccessRow(ws, orders, rowId, SEED.users.erin, null); // row-level, not per status column
    expect(await trAs('erin', run, approve, row)).toMatchObject({ ok: false, code: 'not_assignee' });

    await assignAccessRow(ws, orders, rowId, SEED.users.erin, stageColumnId);
    expect(await trAs('erin', run, approve, row)).toEqual({ ok: true });

    // The assignee check's `row_assignees` join requires an active membership (spec: "suspended assignees don't
    // count"). Since `require_assignee` checks the *acting* actor against `row_assignees`, a suspended actor is
    // also the suspended assignee here; in this harness (which calls `AccessService` directly, bypassing
    // `TenantGuard`) a suspended actor's whole workspace becomes invisible under RLS first (`private.is_member`
    // matches nothing), so `effectiveAccess` itself rejects with `not_found` before check (4) ever runs — over HTTP,
    // `TenantGuard` would already have answered 403 `suspended`. Either way a suspended assignee never counts.
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin]);
    // The cache does not hold membership (TenantGuard re-checks it per request), so this guard-less harness may be answered
    // either way: an exception (RLS hides the workspace) or a `not_found` denial result (cached grant inputs, row RLS).
    // Both deny; what must never happen is a grant.
    try {
      const out = await trAs('erin', run, approve, row).then(
        (r) => r,
        (e: { code?: string }) => ({ ok: false as const, code: e?.code }),
      );
      expect(out).toMatchObject({ ok: false, code: 'not_found' });
    } finally {
      await adminSql(`update public.workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin]);
    }
  });

  test('non-user actors bypass every business-access check (Task 12 decision — see report)', async () => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { stage: 'submitted', amount: 5 } }]);
    const run = await makeRun('submitted', rowId);
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'workflow', userId: null, roles: [], attributes: {} }, requestId: `test-${randomUUID()}` };
    const impossible: TransitionRef = { ...approve, condition: { '>': [{ var: 'row.amount' }, 1e9] } };
    expect(await accessService.transitionAccess(ctx, { id: run.id, workflowId: wf.id, statusColumnId: stageColumnId, tableId: orders.table.id, rowId, startedBy: null }, impossible, { id: rowId })).toEqual({
      ok: true,
    });
    expect(await accessService.startAccess(ctx, wf.id, null, {})).toEqual({ ok: true });
  });

  test('workflowRights: workspace permission or per-workflow right; owner/admin hold everything', async () => {
    const r = await as('alice').put(`/v1/workflows/${wf.id}/access/approver`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false });
    expect(r.status).toBe(200);
    expect(await rightsAs('erin', wf.id)).toEqual({ canStart: false, canViewRuns: true, canDesign: true, canPublish: false });
    expect(await rightsAs('bob', wf.id)).toEqual({ canStart: true, canViewRuns: true, canDesign: true, canPublish: true });
    expect(await rightsAs('carol', wf.id)).toEqual({ canStart: false, canViewRuns: false, canDesign: false, canPublish: false });
  });

  test('GET workflow access returns grants and state locks', async () => {
    const r = await as('alice').get(`/v1/workflows/${wf.id}/access`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      grants: expect.arrayContaining([expect.objectContaining({ roleKey: 'approver' })]),
      stateLocks: expect.any(Array),
    });
  });

  test('PUT workflow access: unknown_attribute on startCondition refs', async () => {
    const r = await as('alice')
      .put(`/v1/workflows/${wf.id}/access/clerk`)
      .send({ canStart: true, startCondition: { '==': [{ var: 'actor.attributes.dept' }, 'ops'] }, canViewRuns: false, canDesign: false, canPublish: false });
    expect(r.body.code).toBe('unknown_attribute');
  });

  test('state column locks: set, locked per row state, manage bypasses, unknown column refused', async () => {
    const r = await as('alice')
      .put(`/v1/workflows/${wf.id}/state-locks`)
      .send([
        { stateKey: 'approved', columnId: col(orders, 'amount'), level: 'read' },
        { stateKey: 'approved', columnId: col(orders, 'salary'), level: 'hidden' },
      ]);
    expect(r.status).toBe(200);

    expect(await lockedAs('carol', orders, { statuses: { stage: 'approved' } })).toEqual({ amount: 'read', salary: 'hidden' });
    expect(await lockedAs('carol', orders, { statuses: { stage: 'draft' } })).toEqual({});
    expect(await lockedAs('alice', orders, { statuses: { stage: 'approved' } })).toEqual({}); // owner canManage -> {}

    const vendors = await makeAccessTable(ws, 'wf_vendors', { owner: 'text' }, { moduleId: orders.table.moduleId });
    const bad = await as('alice').put(`/v1/workflows/${wf.id}/state-locks`).send([{ stateKey: 'approved', columnId: col(vendors, 'owner'), level: 'read' }]);
    expect(bad.body.code).toBe('unknown_column');
  });

  test('rule 7 on workflow access', async () => {
    await grantPermissionRole(ws, 'carol', 'am', ['manage_access']);
    const r = await as('carol')
      .put(`/v1/workflows/${wf.id}/access/member`)
      .send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: true });
    expect(r.body.code).toBe('not_grantable');
  });

  test('transition access: draft versions only, unknown role, echoes input, audited', async () => {
    const wfPublished = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['approver'] }] });
    const wfDraft = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['approver'] }] });
    const approveAccess = { allowedRoles: ['approver'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] };

    expect((await as('alice').put(`/v1/transitions/${wfPublished.transitions.approve}/access`).send(approveAccess)).body.code).toBe('workflow_locked');
    expect((await as('alice').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...approveAccess, allowedRoles: ['ghost'] })).body.code).toBe('unknown_role');

    const r = await as('alice').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send(approveAccess);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ...approveAccess, hubScope: null });

    expect(await adminSql(`select 1 from audit_log where workspace_id=$1 and action='access.transition' and target_id=$2`, [ws, wfDraft.transitions.approve])).not.toHaveLength(0);
  });

  test('rule 7 on transition access applies per role key added or removed', async () => {
    const wfDraft = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['approver'] }] });
    const base = { condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null as number | null, escalationRoles: [] as string[] };

    await as('alice').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...base, allowedRoles: ['approver', 'member'] });

    // carol (manage_access via 'am', not admin) removing 'member' — a role she holds — is a rule 7 change
    expect((await as('carol').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...base, allowedRoles: ['approver'] })).body.code).toBe('not_grantable');

    // an unrelated field, allowedRoles unchanged -> allowed
    const r = await as('carol').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...base, allowedRoles: ['approver', 'member'], escalateAfterHours: 24 });
    expect(r.status).toBe(200);
  });

  test('rule 7 on transition access also applies per role key added or removed from escalationRoles', async () => {
    const wfDraft = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['approver'] }] });
    const base = { allowedRoles: ['approver'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: 24 as number | null };

    // carol (manage_access via 'am', not admin, holds base role 'member') adding 'member' — a role she holds — to
    // escalationRoles is a rule 7 change even though allowedRoles doesn't change
    const denied = await as('carol').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...base, escalationRoles: ['member'] });
    expect(denied.body.code).toBe('not_grantable');
    // `denied.<action>` rows never carry a target_id (audit-denied.interceptor.ts), so the latest one is checked instead
    expect(
      await adminSql(`select actor_id, data from audit_log where workspace_id=$1 and action='denied.access.transition' order by created_at desc, id desc limit 1`, [ws]),
    ).toEqual([{ actor_id: SEED.users.carol, data: { code: 'not_grantable' } }]);

    // the owner may set it; carol may then keep the unchanged list and edit something else
    const setByOwner = await as('alice').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...base, escalationRoles: ['member'] });
    expect(setByOwner.status).toBe(200);
    const unchanged = await as('carol').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...base, escalationRoles: ['member'], escalateAfterHours: 48 });
    expect(unchanged.status).toBe(200);

    // removing 'member' from escalationRoles is also a rule 7 change for carol
    expect((await as('carol').put(`/v1/transitions/${wfDraft.transitions.approve}/access`).send({ ...base, escalationRoles: [] })).body.code).toBe('not_grantable');
  });

  test('cross-workflow isolation: grants and state locks on wf do not leak to another workflow', async () => {
    const wf2 = await makeWorkflowFixture(ws, { status: 'published', transitions: [] });
    const r = await as('alice').get(`/v1/workflows/${wf2.id}/access`);
    expect(r.body.grants).toEqual([]);
    expect(r.body.stateLocks).toEqual([]);
  });
});

// Track D Task 17: the same access rules exercised end to end over HTTP — the transition pipeline's access stage
// (POST /v1/runs/:runId/transitions/:key), run start (POST /v1/tables/:id/rows/:rowId/runs/:col) and the state column
// locks on the row writer. Own workspace and roles; nothing relies on the seeded Acme roles or attributes.
describe('[access] workflow access (pipeline)', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let wfId: string;
  let statusColumnId: string;
  let amountColumnId: string;

  const fire = (user: SeedUser, runId: string, key: string, body: Record<string, unknown> = { input: {} }) =>
    as(user).post(`/v1/runs/${runId}/transitions/${key}`).send(body);
  const newRow = async (amount: number): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { amount } });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const startRun = (user: SeedUser, rowId: string) => as(user).post(`/v1/tables/${tableId}/rows/${rowId}/runs/${statusColumnId}`).send({ input: {} });
  /** A row with a run in `review` (alice starts it; dave, a clerk, submits it). */
  const reviewRun = async (amount = 100): Promise<{ run: string; row: string }> => {
    const row = await newRow(amount);
    const started = await startRun('alice', row);
    expect(started.status).toBe(201);
    const run = (started.body as RunDTO).id;
    const sub = await fire('dave', run, 'submit');
    expect(sub.status).toBe(200);
    return { run, row };
  };
  const rowOf = async (rowId: string) => (await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`)).body.row as { version: number; values: Record<string, unknown> };
  const setAttrs = (user: SeedUser, attributes: Record<string, unknown>) =>
    adminSql(`update public.workspace_members set attributes = $3::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user], JSON.stringify(attributes)]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver']);
    await defineAttr(ws, 'region', 'text');

    const table = await makeTable(ws, 'alice', 'acc_pipe', [colReq('number', { key: 'amount' })]);
    tableId = table.id;
    amountColumnId = table.columns.find((c) => c.key === 'amount')!.id;
    const amountIn: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' } } };
    const w = await makeWorkflow(ws, 'alice', {
      key: 'acc_pipe_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 't_role', name: 'Role', fromStateKey: 'review', toStateKey: 'done' },
        { key: 't_cond', name: 'Cond', fromStateKey: 'review', toStateKey: 'done' },
        { key: 't_assignee', name: 'Assignee', fromStateKey: 'review', toStateKey: 'done' },
        { key: 't_four', name: 'Four eyes', fromStateKey: 'review', toStateKey: 'done' },
        { key: 't_form', name: 'Form', fromStateKey: 'review', toStateKey: 'done' },
        { key: 't_scope', name: 'Scope', fromStateKey: 'review', toStateKey: 'done' },
        { key: 't_map', name: 'Mapped', fromStateKey: 'review', toStateKey: 'done', inputSchema: amountIn, mappings: { amount: { column: 'amount' } } },
      ],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    wfId = w.workflowId;
    statusColumnId = ((await as('alice').get(`/v1/workflows/${wfId}`)).body as { statusColumnId: string }).statusColumnId;

    // a published graph is locked: the access fields are written with the lock trigger off, as transition_pipeline does
    const form = await makeForm(ws, {
      publish: true,
      definition: {
        schema_version: 3,
        settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
        sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields: [{ key: 'amount', type: 'number', required: true }] }],
        actions: [],
      } as never,
    });
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      const set = (key: string, cols: string, vals: unknown[]) =>
        c.query(`update public.transitions set ${cols} where version_id = $1 and key = $2`, [w.versionId, key, ...vals]);
      await set('submit', `allowed_roles = '{clerk}'`, []);
      await set('t_role', `allowed_roles = '{approver}'`, []);
      await set('t_cond', `allowed_roles = '{approver}', condition = '{"<":[{"var":"row.amount"},1000]}'::jsonb`, []);
      await set('t_assignee', `allowed_roles = '{approver}', require_assignee = true`, []);
      await set('t_four', `allowed_roles = '{clerk,approver}', four_eyes = '{"notActorOf":"submit"}'::jsonb`, []);
      await set('t_form', `allowed_roles = '{approver}', form_id = $3, form_version_id = $4`, [form.formId, form.versionId]);
      await set('t_scope', `allowed_roles = '{approver}'`, []);
      await set('t_map', `allowed_roles = '{approver}'`, []);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    // members may view and edit every row by default (the row-scope case narrows and restores this)
    await setGrant(ws, tableId, 'member', ['view', 'edit'], {});
  }, 60_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('start rules over HTTP: 403 cannot_start without can_start, and when the start_condition fails', async () => {
    const r1 = await newRow(1);
    const d1 = await startRun('dave', r1);
    expect(d1.status).toBe(403);
    expect(d1.body.code).toBe('cannot_start');
    const e1 = await startRun('erin', r1);
    expect(e1.status).toBe(403);
    expect(e1.body.code).toBe('cannot_start');

    const grant = { canStart: true, startCondition: { '==': [{ var: 'actor.attributes.region' }, 'south'] }, canViewRuns: true, canDesign: false, canPublish: false };
    expect((await as('alice').put(`/v1/workflows/${wfId}/access/approver`).send(grant)).status).toBe(200);
    await setAttrs('erin', { region: 'north' });
    const denied = await startRun('erin', r1);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('cannot_start');

    await setAttrs('erin', { region: 'south' });
    const ok = await startRun('erin', r1);
    expect(ok.status).toBe(201);

    // dave (clerk, no grant, no region) is still refused on a fresh row
    const r2 = await newRow(2);
    expect((await startRun('dave', r2)).body.code).toBe('cannot_start');
    // owner/admin start regardless of grants
    expect((await startRun('bob', r2)).status).toBe(201);

    // the same startCondition for clerk: dave has no `region` attribute, so the rule fails closed
    expect((await as('alice').put(`/v1/workflows/${wfId}/access/clerk`).send(grant)).status).toBe(200);
    const r3 = await newRow(3);
    const noAttr = await startRun('dave', r3);
    expect(noAttr.status).toBe(403);
    expect(noAttr.body.code).toBe('cannot_start');
    await setAttrs('dave', { region: 'south' });
    expect((await startRun('dave', r3)).status).toBe(201);
  });

  test('a start condition may read actor.team (end to end); a negated read is refused when it is saved', async () => {
    await defineAttr(ws, 'reports_to', 'member');
    const grant = (cond: object) => ({ canStart: true, startCondition: cond, canViewRuns: true, canDesign: false, canPublish: false });
    const put = (cond: object) => as('alice').put(`/v1/workflows/${wfId}/access/clerk`).send(grant(cond));
    const mine = { in: [SEED.users.erin, { var: 'actor.team.reports_to' }] }; // erin is somewhere below the starter
    expect((await put(mine)).status).toBe(200);
    const row = await newRow(5);
    const before = await startRun('dave', row);
    expect(before.status).toBe(403);
    expect(before.body.code).toBe('cannot_start');
    await setAttrs('carol', { reports_to: SEED.users.dave });
    await setAttrs('erin', { reports_to: SEED.users.carol });
    expect((await startRun('dave', row)).status).toBe(201);
    const negated = await put({ '!': [mine] });
    expect(negated.status).toBe(422);
    expect(negated.body.code).toBe('scope_not_compilable');
    const computed = await put({ in: [SEED.users.erin, { var: { cat: ['actor.team.', 'reports_to'] } }] });
    expect(computed.body.code).toBe('scope_not_compilable');
    await setAttrs('carol', {});
    await setAttrs('erin', {});
  });

  test('403 transition_role for an actor outside the allowed roles', async () => {
    const { run } = await reviewRun();
    const r = await fire('carol', run, 't_role');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('transition_role');
    expect((await fire('erin', run, 't_role')).status).toBe(200);
  });

  test('403 transition_condition when the access condition over the row is false', async () => {
    const big = await reviewRun(5000);
    const r = await fire('erin', big.run, 't_cond');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('transition_condition');
    const small = await reviewRun(10);
    expect((await fire('erin', small.run, 't_cond')).status).toBe(200);
  });

  test('403 not_assignee until the actor is assigned on that status column', async () => {
    const { run, row } = await reviewRun();
    const r = await fire('erin', run, 't_assignee');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('not_assignee');

    // the row_assignees row is written directly (this suite tests the pipeline check, not Track P's assignees endpoint). A row-level assignee (no status column) does not count.
    const meta = await toTableMeta(await as('alice').get(`/v1/tables/${tableId}`).then((r) => r.body));
    await assignAccessRow(ws, meta, row, SEED.users.erin, null);
    expect((await fire('erin', run, 't_assignee')).body.code).toBe('not_assignee');
    await assignAccessRow(ws, meta, row, SEED.users.erin, statusColumnId);
    expect((await fire('erin', run, 't_assignee')).status).toBe(200);
  });

  test('403 four_eyes for the submitter; another actor passes', async () => {
    const { run } = await reviewRun(); // dave submitted
    const r = await fire('dave', run, 't_four');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('four_eyes');
    expect((await fire('erin', run, 't_four')).status).toBe(200);
  });

  test('403 row_scope when the row is outside the actor edit scope', async () => {
    const { run } = await reviewRun(); // created by alice
    await setGrant(ws, tableId, 'member', ['view', 'edit'], { edit: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
    try {
      const r = await fire('erin', run, 't_scope');
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('row_scope');
      // order: carol is out of scope and not an approver; row_scope is reported before transition_role
      const c = await fire('carol', run, 't_role');
      expect(c.status).toBe(403);
      expect(c.body.code).toBe('row_scope');
    } finally {
      await setGrant(ws, tableId, 'member', ['view', 'edit'], {});
    }
    expect((await fire('erin', run, 't_scope')).status).toBe(200);
  });

  test('order: an actor failing the roles check and the form gets transition_role, not invalid_form', async () => {
    const { run } = await reviewRun();
    const r = await fire('carol', run, 't_form', { input: {} });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('transition_role');
    // an allowed actor does reach the form stage; invalid_form comes from Track O's FormsService (the published form requires `amount`)
    const allowed = await fire('erin', run, 't_form', { input: {} });
    expect(allowed.status).toBe(422);
    expect(allowed.body.code).toBe('invalid_form');
  });

  test('state column locks: user PATCH -> 403 state_locked; the engine mapped write succeeds; manage role bypasses', async () => {
    const lock = await as('alice').put(`/v1/workflows/${wfId}/state-locks`).send([{ stateKey: 'review', columnId: amountColumnId, level: 'read' }]);
    expect(lock.status).toBe(200);

    const { run, row } = await reviewRun(100);
    const v = (await rowOf(row)).version;
    const blocked = await as('carol').patch(`/v1/tables/${tableId}/rows/${row}`).send({ values: { amount: 9 }, expectedVersion: v });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('state_locked');
    expect((await rowOf(row)).values.amount).toBe(100);

    // the engine's mapped write, through a fired transition, is not a user edit
    const fired = await fire('erin', run, 't_map', { input: { amount: 9 }, confirmWarnings: true });
    expect(fired.status).toBe(200);
    expect((await rowOf(row)).values.amount).toBe(9);
    // the lock is tied to the state: the run is now in `done`, so carol may edit
    const v3 = (await rowOf(row)).version;
    const after = await as('carol').patch(`/v1/tables/${tableId}/rows/${row}`).send({ values: { amount: 11 }, expectedVersion: v3 });
    expect(after.status).toBe(200);
    expect((await rowOf(row)).values.amount).toBe(11);

    // manage role (admin) bypasses the lock while the row is still in `review`
    const other = await reviewRun(100);
    const v2 = (await rowOf(other.row)).version;
    const bypass = await as('bob').patch(`/v1/tables/${tableId}/rows/${other.row}`).send({ values: { amount: 7 }, expectedVersion: v2 });
    expect(bypass.status).toBe(200);
    expect((await rowOf(other.row)).values.amount).toBe(7);

    // a plain member with a table `manage` grant bypasses the lock too
    await setGrant(ws, tableId, 'approver', ['view', 'edit', 'manage']);
    try {
      const third = await reviewRun(100);
      const v4 = (await rowOf(third.row)).version;
      const viaGrant = await as('erin').patch(`/v1/tables/${tableId}/rows/${third.row}`).send({ values: { amount: 5 }, expectedVersion: v4 });
      expect(viaGrant.status).toBe(200);
      expect((await rowOf(third.row)).values.amount).toBe(5);
    } finally {
      await setGrant(ws, tableId, 'approver', ['view', 'edit'], {});
    }
  });

  test('row list and detail say which columns the row state locks, so a client opens no editor a save would refuse', async () => {
    const lock = await as('alice').put(`/v1/workflows/${wfId}/state-locks`).send([{ stateKey: 'review', columnId: amountColumnId, level: 'read' }]);
    expect(lock.status).toBe(200);
    const { run, row } = await reviewRun(100);
    const listed = async (who: SeedUser) => {
      const res = await as(who).get(`/v1/tables/${tableId}/rows?limit=200`);
      expect(res.status).toBe(200);
      return (res.body.rows as { id: string; locked?: string[] }[]).find((r) => r.id === row);
    };
    const detailed = async (who: SeedUser) => (await as(who).get(`/v1/tables/${tableId}/rows/${row}`)).body.row as { locked?: string[] };

    // carol can edit `amount` by role, and the row's state (`review`) locks it: both reads say so
    expect((await listed('carol'))?.locked).toEqual(['amount']);
    expect((await detailed('carol')).locked).toEqual(['amount']);
    // a manage holder (admin) is not subject to the lock, so nothing is listed for them
    expect((await listed('bob'))?.locked).toBeUndefined();
    expect((await detailed('bob')).locked).toBeUndefined();

    // the lock follows the state: once the run leaves `review`, the column is no longer listed
    expect((await fire('erin', run, 't_map', { input: { amount: 9 }, confirmWarnings: true })).status).toBe(200);
    expect((await listed('carol'))?.locked).toBeUndefined();
    expect((await detailed('carol')).locked).toBeUndefined();
  });

  test('locked tells a reader nothing they cannot see: read-only columns, a hidden status column and rows outside the edit scope give none', async () => {
    const { row } = await reviewRun(100); // in `review`, created by alice
    const listed = async () => (((await as('carol').get(`/v1/tables/${tableId}/rows?limit=200`)).body.rows as { id: string; locked?: string[]; values: Record<string, unknown> }[]).find((r) => r.id === row));
    const detailed = async () => (await as('carol').get(`/v1/tables/${tableId}/rows/${row}`)).body.row as { locked?: string[]; values: Record<string, unknown> };
    const clearColumnLevels = () => adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [ws, tableId]);
    try {
      expect((await as('alice').put(`/v1/workflows/${wfId}/state-locks`).send([{ stateKey: 'review', columnId: amountColumnId, level: 'read' }])).status).toBe(200);
      expect((await listed())?.locked).toEqual(['amount']);
      expect((await detailed()).locked).toEqual(['amount']);
      expect((await listed())?.values.amount).toBeDefined(); // a read lock keeps the value
      expect((await detailed()).values.amount).toBeDefined();

      // (a) a column the reader can only read has no editor to warn about: not listed
      await setColumnLevel(ws, tableId, 'amount', 'member', 'read');
      expect((await listed())?.locked).toBeUndefined();
      expect((await detailed()).locked).toBeUndefined();
      await clearColumnLevels();

      // (c) the status column hidden from the reader: no lock is derived from it, so the row's state does not leak
      await setColumnLevel(ws, tableId, 'stage', 'member', 'hidden');
      expect((await listed())?.locked).toBeUndefined();
      expect((await detailed()).locked).toBeUndefined();
      await clearColumnLevels();

      // the row outside the reader's edit scope: they may not edit it, so nothing is listed
      await setGrant(ws, tableId, 'member', ['view', 'edit'], { edit: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
      expect((await listed())?.locked).toBeUndefined();
      expect((await detailed()).locked).toBeUndefined();
      await setGrant(ws, tableId, 'member', ['view', 'edit'], {});

      // (b) a lock that hides the column in this state drops the VALUE from the row (spec 2026-11-20-state-lock-hidden-reads, wb#719) but the column stays in
      // `locked` (list and detail), so the client renders the empty cell read-only instead of offering an editor whose save the writer refuses
      expect((await as('alice').put(`/v1/workflows/${wfId}/state-locks`).send([{ stateKey: 'review', columnId: amountColumnId, level: 'hidden' }])).status).toBe(200);
      expect((await listed())?.locked).toEqual(['amount']);
      expect((await detailed()).locked).toEqual(['amount']);
      expect((await listed())?.values).not.toHaveProperty('amount');
      expect((await detailed()).values).not.toHaveProperty('amount');
    } finally {
      await clearColumnLevels();
      await setGrant(ws, tableId, 'member', ['view', 'edit'], {});
      await as('alice').put(`/v1/workflows/${wfId}/state-locks`).send([{ stateKey: 'review', columnId: amountColumnId, level: 'read' }]);
    }
  });
});
