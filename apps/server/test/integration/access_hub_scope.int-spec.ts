// SP-CB-06: a transition's hub scope is a check of its own. A broader row scope of another role does not lift it, a rewrite of the free-form
// condition does not remove it, owner and admin are held to it, it is audited, and a clear or change is an admin's. Fictional hubs and users.
import type { JsonLogic } from '@wb/types';
import { randomUUID } from 'node:crypto';
import { AccessService } from '../../src/modules/access/access.service';
import type { TransitionRef } from '../../src/modules/access/workflow-access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import {
  addRole,
  colReq,
  defineAttr,
  dropCreatedWorkspaces,
  grantPermissionRole,
  makeTable,
  makeWorkflow,
  makeWorkflowFixture,
  makeWorkspace,
  setColumnLevel,
  setGrant,
  setRoleKeys,
} from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

const hubIsMine: JsonLogic = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };

describe('[access] transition hub scope', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let statusColumnId: string;
  let versionId: string;
  let workflowId: string;

  const fire = (user: SeedUser, runId: string, key: string) => as(user).post(`/v1/runs/${runId}/transitions/${key}`).send({ input: {} });
  const setHub = (user: SeedUser, hub: string | null) =>
    adminSql(`update public.workspace_members set attributes = $3::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user], JSON.stringify(hub === null ? {} : { hub })]);
  /** A row in hub `hub` with a run waiting in `review` (alice starts it; dave, a clerk, submits it). */
  const reviewRun = async (hub: string): Promise<string> => (await reviewRow(hub)).runId;
  const reviewRow = async (hub: string): Promise<{ runId: string; rowId: string }> => {
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { hub } });
    expect(row.status).toBe(201);
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    expect(started.status).toBe(201);
    expect((await fire('dave', started.body.id, 'submit')).status).toBe(200);
    return { runId: started.body.id as string, rowId: row.body.id as string };
  };
  const accessBody = (over: Record<string, unknown> = {}) => ({ allowedRoles: ['approver'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], ...over });
  const draftTransition = async (hubScope: JsonLogic | null = null): Promise<string> => {
    const wf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['approver'], hubScope }] });
    return wf.transitions.approve!;
  };
  const hubScopeOf = async (transitionId: string): Promise<unknown> => (await adminSql<{ hub_scope: unknown }>(`select hub_scope from public.transitions where id = $1`, [transitionId]))[0]!.hub_scope;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver']);
    await setRoleKeys(ws, 'bob', ['approver']);
    await grantPermissionRole(ws, 'carol', 'access_editor', ['manage_access']);
    await defineAttr(ws, 'hub', 'text');

    const table = await makeTable(ws, 'alice', 'hub_scope_orders', [colReq('text', { key: 'hub' })]);
    tableId = table.id;
    const w = await makeWorkflow(ws, 'alice', {
      key: 'hub_scope_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 't_hub', name: 'Hub', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    versionId = w.versionId;
    workflowId = w.workflowId;
    statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    // a published graph is locked: the access fields are written with the lock trigger off, as transition_pipeline does
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set allowed_roles = '{clerk}' where version_id = $1 and key = 'submit'`, [versionId]);
      await c.query(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 't_hub'`, [versionId, JSON.stringify(hubIsMine)]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    // members hold an unscoped view and edit of every row: the widest row scope there is
    await setGrant(ws, tableId, 'member', ['view', 'edit'], {});
    // ... but the hub is read-only to them: an actor who could edit the column the scope reads could lift it (see the fire-time test below)
    await setColumnLevel(ws, tableId, 'hub', 'member', 'read');
  }, 60_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a hub-scoped actor with an unscoped row scope is refused on another hub and allowed on their own', async () => {
    await setHub('erin', 'north');
    const south = await reviewRun('south');
    const refused = await fire('erin', south, 't_hub');
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('transition_hub_scope');
    // the refusal does not claim the actor has a hub: it says the row or the profile does not meet the scope
    expect(refused.body.message).toContain('hub scope');
    expect(refused.body.message).not.toContain('your hub');
    const north = await reviewRun('north');
    expect((await fire('erin', north, 't_hub')).status).toBe(200);
  });

  test('fire time: an actor who can edit the column the scope reads is refused, even on their own hub', async () => {
    await setHub('erin', 'north');
    const run = await reviewRun('north');
    await setColumnLevel(ws, tableId, 'hub', 'member', 'edit');
    try {
      const r = await fire('erin', run, 't_hub');
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('transition_hub_scope');
    } finally {
      await setColumnLevel(ws, tableId, 'hub', 'member', 'read');
    }
    expect((await fire('erin', run, 't_hub')).status).toBe(200);
  });

  test('bulk fire reports a row of another hub as refused and fires the rest', async () => {
    await setHub('erin', 'north');
    const south = await reviewRow('south');
    const north = await reviewRow('north');
    const r = await as('erin').post(`/v1/tables/${tableId}/transitions/t_hub/bulk`).set('Idempotency-Key', `hub-bulk-${randomUUID()}`).send({ workflowId, rowIds: [south.rowId, north.rowId] });
    expect(r.status).toBe(200);
    expect((r.body.fired as { rowId: string }[]).map((x) => x.rowId)).toEqual([north.rowId]);
    expect(r.body.failed).toEqual([expect.objectContaining({ rowId: south.rowId, code: 'transition_hub_scope' })]);
  });

  test('My tasks lists a run only when the actor passes the hub scope of its transition', async () => {
    await setHub('erin', 'north');
    const south = await reviewRun('south');
    const north = await reviewRun('north');
    const tasks = (await as('erin').get(`/v1/workspaces/${ws}/my-tasks`).query({ limit: 100 })).body as { items: { run: { id: string } }[] };
    const ids = tasks.items.map((x) => x.run.id);
    expect(ids).toContain(north);
    expect(ids).not.toContain(south);
  });

  test('a waiting automatic transition fired by hand is held to the scope too', async () => {
    await setHub('erin', 'north');
    const south = await reviewRun('south');
    const north = await reviewRun('north');
    const setAuto = async (on: boolean) => {
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query(`set local session_replication_role = replica`);
        await c.query(`update public.transitions set is_automatic = $2 where version_id = $1 and key = 't_hub'`, [versionId, on]);
        await c.query('commit');
      } finally {
        c.release();
      }
    };
    await setAuto(true);
    try {
      expect((await fire('erin', south, 't_hub')).body.code).toBe('transition_hub_scope');
      expect((await fire('erin', north, 't_hub')).status).toBe(200);
    } finally {
      await setAuto(false);
    }
  });

  test('a non-user actor (system, workflow, inflow) is not held to the hub scope', async () => {
    const svc = t.app.get(AccessService);
    const run = await reviewRow('south');
    const ref: TransitionRef = { key: 't_hub', allowedRoles: ['approver'], condition: null, hubScope: hubIsMine, requireAssignee: false, fourEyes: null };
    for (const kind of ['system', 'workflow', 'inflow'] as const) {
      const ctx = { workspaceId: ws, actor: { kind, userId: null, roles: [], attributes: {} }, requestId: `hub-${kind}` } as never;
      const runRef = { id: run.runId, workflowId: randomUUID(), statusColumnId, tableId, rowId: run.rowId, startedBy: null };
      expect(await svc.transitionAccess(ctx, runRef, ref, { hub: 'south' })).toEqual({ ok: true });
    }
  });

  test('owner and admin are held to it: refused without a hub, allowed in their own', async () => {
    await setHub('erin', 'north');
    const run = await reviewRun('south');
    for (const user of ['alice', 'bob'] as const) {
      const r = await fire(user, run, 't_hub');
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('transition_hub_scope');
    }
    await setHub('bob', 'south');
    expect((await fire('bob', run, 't_hub')).status).toBe(200);
    await setHub('bob', null);
  });

  test('an actor with no hub attribute is refused (fail closed)', async () => {
    await setHub('erin', null);
    const run = await reviewRun('north');
    expect((await fire('erin', run, 't_hub')).body.code).toBe('transition_hub_scope');
  });

  test('available transitions leave out one the actor fails the hub scope of', async () => {
    await setHub('erin', 'north');
    const south = await reviewRun('south');
    const north = await reviewRun('north');
    const keys = async (run: string) => ((await as('erin').get(`/v1/runs/${run}/available-transitions`)).body as { key: string }[]).map((x) => x.key);
    expect(await keys(south)).toEqual([]);
    expect(await keys(north)).toEqual(['t_hub']);
  });

  test('rewriting the free-form condition leaves the hub scope where it is', async () => {
    const id = await draftTransition(hubIsMine);
    expect((await as('alice').put(`/v1/transitions/${id}/access`).send(accessBody({ condition: { '>': [1, 0] } }))).status).toBe(200);
    expect(await hubScopeOf(id)).toEqual(hubIsMine);
    expect((await as('alice').put(`/v1/transitions/${id}/access`).send(accessBody({ condition: null }))).body.hubScope).toEqual(hubIsMine);
  });

  test('an admin sets, changes and clears it; the response and the audit entry carry it', async () => {
    const id = await draftTransition();
    const set = await as('alice').put(`/v1/transitions/${id}/access`).send(accessBody({ hubScope: hubIsMine }));
    expect(set.status).toBe(200);
    expect(set.body.hubScope).toEqual(hubIsMine);
    expect(await hubScopeOf(id)).toEqual(hubIsMine);
    const audit = await adminSql<{ data: { before: { hubScope: unknown }; after: { hubScope: unknown } } }>(
      `select data from audit_log where workspace_id = $1 and action = 'access.transition' and target_id = $2 order by created_at desc limit 1`,
      [ws, id],
    );
    expect(audit[0]!.data.before.hubScope).toBeNull();
    expect(audit[0]!.data.after.hubScope).toEqual(hubIsMine);
    const cleared = await as('alice').put(`/v1/transitions/${id}/access`).send(accessBody({ hubScope: null }));
    expect(cleared.body.hubScope).toBeNull();
    expect(await hubScopeOf(id)).toBeNull();
  });

  test('a holder of manage_access who is not an admin can set a scope but not change or clear one, and not for a role they hold', async () => {
    const empty = await draftTransition();
    expect((await as('carol').put(`/v1/transitions/${empty}/access`).send(accessBody({ hubScope: hubIsMine }))).status).toBe(200);
    for (const hubScope of [null, { '==': [{ var: 'row.hub' }, 'north'] }]) {
      const r = await as('carol').put(`/v1/transitions/${empty}/access`).send(accessBody({ hubScope }));
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('not_grantable');
    }
    expect(await hubScopeOf(empty)).toEqual(hubIsMine);
    // leaving it as it is (absent, or the same value) is not a change
    expect((await as('carol').put(`/v1/transitions/${empty}/access`).send(accessBody())).status).toBe(200);
    expect((await as('carol').put(`/v1/transitions/${empty}/access`).send(accessBody({ hubScope: hubIsMine }))).status).toBe(200);
    // rule 7: carol holds access_editor, so a scope on a transition that role may fire is not hers to set
    const own = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'approve', allowedRoles: ['access_editor'] }] });
    const r = await as('carol').put(`/v1/transitions/${own.transitions.approve}/access`).send(accessBody({ allowedRoles: ['access_editor'], hubScope: hubIsMine }));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('not_grantable');
  });

  test('refuses a scope that reads an attribute the workspace does not define, or calls a rule', async () => {
    const id = await draftTransition();
    const unknown = await as('alice').put(`/v1/transitions/${id}/access`).send(accessBody({ hubScope: { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.ghost' }] } }));
    expect(unknown.body.code).toBe('unknown_attribute');
    const rule = await as('alice').put(`/v1/transitions/${id}/access`).send(accessBody({ hubScope: { rule: ['some_rule'] } }));
    expect(rule.status).toBeGreaterThanOrEqual(400);
    expect(await hubScopeOf(id)).toBeNull();
  });

  test('a new draft copied from a published version keeps the scope', async () => {
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'approve', allowedRoles: ['approver'], hubScope: hubIsMine }] });
    const rb = await as('alice').post(`/v1/workflow-versions/${wf.versionId}/rollback`).send({});
    expect(rb.status).toBe(201);
    const g = (await as('alice').get(`/v1/workflow-versions/${rb.body.id}`)).body as { transitions: { key: string; hubScope: unknown }[] };
    expect(g.transitions.find((x) => x.key === 'approve')?.hubScope).toEqual(hubIsMine);
  });
});
