import { AccessOverviewDTOSchema, type ModuleAccessGrant, type TableAccessDTO, type WorkflowAccessDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace } from '../support/factories';
import { adminClient } from '../support/db';
import { as } from '../support/http';

describe('[access] access overview in one read (SP1-08c)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const setup = async () => {
    const ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const t1 = await makeTable(ws, 'alice', 'orders', [], { memberActions: null });
    const t2 = await makeTable(ws, 'alice', 'items', [], { memberActions: null });
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
    await as('alice').put(`/v1/modules/${t1.moduleId}/access/member`).send({ actions: ['view', 'comment'], scopes: {} }).expect(200);
    await as('alice').put(`/v1/tables/${t1.id}/access/member`).send({ actions: ['view', 'edit'], scopes: {} }).expect(200);
    await as('alice').put(`/v1/tables/${t2.id}/access/member`).send({ actions: ['view'], scopes: { view: { '==': [1, 1] } } }).expect(200);
    await as('alice').put(`/v1/workflows/${wf.id}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false }).expect(200);
    return { ws, t1, t2, wf };
  };

  test('the rows are exactly those of the per-object access reads', async () => {
    const { ws, t1, t2, wf } = await setup();
    const res = await as('alice').get(`/v1/workspaces/${ws}/access-overview`).expect(200);
    const all = AccessOverviewDTOSchema.parse(res.body);

    const modGrants = (await as('alice').get(`/v1/modules/${t1.moduleId}/access`).expect(200)).body as ModuleAccessGrant[];
    expect(all.moduleGrants.filter((g) => g.moduleId === t1.moduleId)).toEqual(modGrants);
    for (const tb of [t1, t2]) {
      const one = (await as('alice').get(`/v1/tables/${tb.id}/access`).expect(200)).body as TableAccessDTO;
      expect(all.tableGrants.filter((g) => g.tableId === tb.id)).toEqual(one.grants);
    }
    const wfOne = (await as('alice').get(`/v1/workflows/${wf.id}/access`).expect(200)).body as WorkflowAccessDTO;
    expect(all.workflowGrants.filter((g) => g.workflowId === wf.id)).toEqual(wfOne.grants);
    expect(all.tableGrants.find((g) => g.tableId === t2.id)!.scopes).toEqual({ view: { '==': [1, 1] } });
  });

  test('another workspace\'s grants never appear; without manage_access it is 403; a stranger gets 404', async () => {
    const mine = await setup();
    const theirs = await setup();
    const all = AccessOverviewDTOSchema.parse((await as('alice').get(`/v1/workspaces/${mine.ws}/access-overview`).expect(200)).body);
    const ids = JSON.stringify(all);
    expect(ids).not.toContain(theirs.t1.id);
    expect(ids).not.toContain(theirs.wf.id);
    await as('bob').get(`/v1/workspaces/${mine.ws}/access-overview`).expect(403);
    await as('dave').get(`/v1/workspaces/${mine.ws}/access-overview`).expect(404);
  });
  test('hub-scoped transitions of the published version are listed by workflow and transition key (no rule, no values); other workspaces and drafts never appear', async () => {
    const mine = await setup();
    const theirs = await setup();
    const scope = JSON.stringify({ '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] });
    // written with the published-graph lock off, as the access PUT cannot reach a published version
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      for (const w of [mine, theirs]) await c.query(`update public.transitions set hub_scope = $2::jsonb where workspace_id = $1 and key = 'go'`, [w.ws, scope]);
      await c.query('commit');
    } finally {
      c.release();
    }
    const all = AccessOverviewDTOSchema.parse((await as('alice').get(`/v1/workspaces/${mine.ws}/access-overview`).expect(200)).body);
    expect(all.hubScopes).toEqual([{ workflowId: mine.wf.id, transitionKey: 'go' }]);
    expect(JSON.stringify(all)).not.toContain('actor.attributes');
    const none = AccessOverviewDTOSchema.parse((await as('alice').get(`/v1/workspaces/${(await setup()).ws}/access-overview`).expect(200)).body);
    expect(none.hubScopes).toEqual([]);
  });
});
