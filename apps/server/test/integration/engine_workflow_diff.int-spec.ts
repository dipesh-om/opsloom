import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { adminSql } from '../support/db';
import { as } from '../support/http';

describe('[workflows] version diff and rollback', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    other = (await makeWorkspace('bob')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** v1 published; v2 a draft with a new state, a changed workflow-level setting and an emitter holding a secret. */
  async function twoVersions(key: string) {
    const w = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: 'Diffable' })).body;
    const v1 = w.versions[0].id as string;
    expect((await as('alice').post(`/v1/workflow-versions/${v1}/publish`).send({})).status).toBe(200);
    const v2 = (await as('alice').post(`/v1/workflows/${w.id}/draft`)).body.id as string;
    expect((await as('alice').post(`/v1/workflow-versions/${v2}/states`).send({ key: 'review', name: 'Review', kind: 'normal' })).status).toBe(201);
    const em = await as('alice').post(`/v1/workflow-versions/${v2}/emitters`).send({
      emitOn: 'state_enter', target: 'notify', config: { title: 'Hi', apiKey: 'sk-live-111' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, stateKey: 'review', position: 0,
    });
    expect(em.status).toBe(201);
    return { workflowId: w.id as string, v1, v2 };
  }

  test('diff reports added states and emitters, never a secret; both directions; same workflow only', async () => {
    const { workflowId, v1, v2 } = await twoVersions('dif_a');
    const res = await as('alice').get(`/v1/workflow-versions/${v2}/diff?against=${v1}`);
    expect(res.status).toBe(200);
    expect(res.body.from).toMatchObject({ id: v1, version: 1 });
    expect(res.body.to).toMatchObject({ id: v2, version: 2 });
    expect(res.body.diff.empty).toBe(false);
    expect(res.body.diff.states.added).toEqual(['review']);
    expect(res.body.diff.emitters.added).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain('sk-live-111');
    expect((await as('alice').get(`/v1/workflow-versions/${v1}/diff?against=${v2}`)).body.diff.states.removed).toEqual(['review']);
    expect((await as('alice').get(`/v1/workflow-versions/${v1}/diff?against=${v1}`)).body.diff.empty).toBe(true);

    // a version of another workflow is not comparable (404, as if absent)
    const w2 = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'dif_b', name: 'Other' })).body;
    expect((await as('alice').get(`/v1/workflow-versions/${v2}/diff?against=${w2.versions[0].id}`)).status).toBe(404);
    expect(workflowId).toBeTruthy();
  });

  test('diff: design only (403 for a member, 404 for an outsider), against is required', async () => {
    const { v1, v2 } = await twoVersions('dif_c');
    expect((await as('carol').get(`/v1/workflow-versions/${v2}/diff?against=${v1}`)).status).toBe(403);
    expect((await as('bob').get(`/v1/workflow-versions/${v2}/diff?against=${v1}`)).status).toBe(404);
    expect((await as('alice').get(`/v1/workflow-versions/${v2}/diff`)).status).toBe(422);
    // an `against` from another workspace is 404 for alice; an outsider cannot roll back
    const foreign = (await as('bob').post(`/v1/workspaces/${other}/workflows`).send({ key: 'dif_x', name: 'Foreign' })).body.versions[0].id as string;
    expect((await as('alice').get(`/v1/workflow-versions/${v2}/diff?against=${foreign}`)).status).toBe(404);
    expect((await as('bob').post(`/v1/workflow-versions/${v1}/rollback`).send({})).status).toBe(404);
  });

  test('rollback makes a new draft from an old version; refused while a draft exists; audited', async () => {
    const { workflowId, v1, v2 } = await twoVersions('dif_d');
    // v2 is still a draft → no second draft
    const busy = await as('alice').post(`/v1/workflow-versions/${v1}/rollback`).send({});
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('conflict');
    // publish v2, then roll back to v1: a draft v3 with v1's graph
    expect((await as('carol').post(`/v1/workflow-versions/${v1}/rollback`).send({})).status).toBe(403);
    const g = (await as('alice').get(`/v1/workflow-versions/${v2}`)).body;
    for (const e of g.emitters) expect((await as('alice').delete(`/v1/emitters/${e.id}`)).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${v2}/publish`).send({})).status).toBe(200);
    const rb = await as('alice').post(`/v1/workflow-versions/${v1}/rollback`).send({});
    expect(rb.status).toBe(201);
    expect(rb.body).toMatchObject({ version: 3, status: 'draft', workflowId });
    const d = await as('alice').get(`/v1/workflow-versions/${rb.body.id}/diff?against=${v1}`);
    expect(d.body.diff.empty).toBe(true);
    // rolling back to a draft is not a rollback
    expect((await as('alice').post(`/v1/workflow-versions/${rb.body.id}/rollback`).send({})).status).toBe(409);
    const rows = await adminSql<{ target_id: string; data: Record<string, unknown> }>(`select target_id, data from audit_log where workspace_id = $1 and action = 'workflow.rolled_back'`, [ws]);
    expect(rows.find((r) => r.target_id === rb.body.id)?.data).toMatchObject({ workflowId, fromVersion: 1, version: 3 });
  });
});
