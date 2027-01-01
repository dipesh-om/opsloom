import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { adminSql } from '../support/db';
import { as } from '../support/http';

describe('[workflows] workflow templates', () => {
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

  /** A workflow whose draft has a second state and an emitter holding a secret. */
  async function source(key: string) {
    const w = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: 'Source flow' })).body;
    const v = w.versions[0].id as string;
    expect((await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'review', name: 'Review', kind: 'normal' })).status).toBe(201);
    const em = await as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
      emitOn: 'state_enter', target: 'notify', config: { title: 'Hi', apiKey: 'sk-live-222' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, stateKey: 'review', position: 0,
    });
    expect(em.status).toBe(201);
    return { workflowId: w.id as string, v };
  }

  test('save from a version, list, use to start a new workflow, delete; no secret is stored', async () => {
    const { v } = await source('tpl_a');
    const made = await as('alice').post(`/v1/workspaces/${ws}/workflow-templates`).send({ versionId: v, name: 'Review flow', description: 'Two steps' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: 'Review flow', description: 'Two steps', sourceWorkflowKey: 'tpl_a', states: 3 });
    expect(made.body.document).toBeUndefined(); // the list shape stays light
    const list = await as('alice').get(`/v1/workspaces/${ws}/workflow-templates`);
    expect(list.status).toBe(200);
    expect(list.body.map((x: { id: string }) => x.id)).toContain(made.body.id);
    const stored = await adminSql<{ d: string }>(`select document::text as d from workflow_templates where id = '${made.body.id}'`);
    expect(stored[0]!.d).not.toContain('sk-live-222');

    const used = await as('alice').post(`/v1/workspaces/${ws}/workflow-templates/${made.body.id}/use`).send({ key: 'tpl_a_copy', name: 'From template' });
    expect(used.status).toBe(201);
    expect(used.body.workflow).toMatchObject({ key: 'tpl_a_copy', name: 'From template' });
    expect(used.body.maskedPaths.length).toBeGreaterThan(0);
    const g = (await as('alice').get(`/v1/workflow-versions/${used.body.workflow.versions[0].id}`)).body;
    expect(g.states.map((s: { key: string }) => s.key).sort()).toEqual(['done', 'review', 'start']);
    // using it again with the same key is a duplicate
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflow-templates/${made.body.id}/use`).send({ key: 'tpl_a_copy' })).status).toBe(409);

    expect((await as('alice').delete(`/v1/workspaces/${ws}/workflow-templates/${made.body.id}`)).status).toBe(204);
    expect((await as('alice').delete(`/v1/workspaces/${ws}/workflow-templates/${made.body.id}`)).status).toBe(404);
    const audit = await adminSql<{ action: string }>(`select action from audit_log where workspace_id = '${ws}' and action like 'workflow_template.%' order by created_at`);
    expect(audit.map((a) => a.action)).toEqual(['workflow_template.created', 'workflow_template.used', 'workflow_template.deleted']);
  });

  test('names are unique per workspace; bad input is refused', async () => {
    const { v } = await source('tpl_b');
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflow-templates`).send({ versionId: v, name: 'Same name' })).status).toBe(201);
    const dup = await as('alice').post(`/v1/workspaces/${ws}/workflow-templates`).send({ versionId: v, name: 'Same name' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('duplicate_key');
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflow-templates`).send({ versionId: v, name: '' })).status).toBe(422);
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflow-templates`).send({ name: 'No version' })).status).toBe(422);
  });

  test('design only (403 member, 404 outsider); a version of another workspace cannot be saved; templates stay in their workspace', async () => {
    const { v } = await source('tpl_c');
    const made = (await as('alice').post(`/v1/workspaces/${ws}/workflow-templates`).send({ versionId: v, name: 'Private one' })).body;
    expect((await as('carol').post(`/v1/workspaces/${ws}/workflow-templates`).send({ versionId: v, name: 'By member' })).status).toBe(403);
    expect((await as('carol').get(`/v1/workspaces/${ws}/workflow-templates`)).status).toBe(403);
    expect((await as('carol').post(`/v1/workspaces/${ws}/workflow-templates/${made.id}/use`).send({ key: 'x' })).status).toBe(403);
    expect((await as('carol').delete(`/v1/workspaces/${ws}/workflow-templates/${made.id}`)).status).toBe(403);
    expect((await as('bob').get(`/v1/workspaces/${ws}/workflow-templates`)).status).toBe(404);
    // bob's own workspace: no sight of alice's template, and alice's version is not his to save
    expect((await as('bob').get(`/v1/workspaces/${other}/workflow-templates`)).body).toEqual([]);
    expect((await as('bob').post(`/v1/workspaces/${other}/workflow-templates/${made.id}/use`).send({ key: 'x' })).status).toBe(404);
    expect((await as('bob').delete(`/v1/workspaces/${other}/workflow-templates/${made.id}`)).status).toBe(404);
    expect((await as('bob').post(`/v1/workspaces/${other}/workflow-templates`).send({ versionId: v, name: 'Stolen' })).status).toBe(404);
    // alice cannot save her workspace's version into bob's workspace either
    expect((await as('alice').post(`/v1/workspaces/${other}/workflow-templates`).send({ versionId: v, name: 'Wrong ws' })).status).toBe(404);
  });

  test('a workspace keeps at most 100 templates', async () => {
    const own = (await makeWorkspace('alice')).id;
    const w = (await as('alice').post(`/v1/workspaces/${own}/workflows`).send({ key: 'tpl_cap', name: 'Cap' })).body;
    const v = w.versions[0].id as string;
    expect((await as('alice').post(`/v1/workspaces/${own}/workflow-templates`).send({ versionId: v, name: 'first' })).status).toBe(201);
    await adminSql(`insert into workflow_templates (workspace_id, name, source_workflow_key, document) select workspace_id, 'bulk ' || g, source_workflow_key, document from workflow_templates, generate_series(1, 98) g where workspace_id = '${own}'`);
    expect((await as('alice').post(`/v1/workspaces/${own}/workflow-templates`).send({ versionId: v, name: 'the hundredth' })).status).toBe(201);
    const over = await as('alice').post(`/v1/workspaces/${own}/workflow-templates`).send({ versionId: v, name: 'one too many' });
    expect(over.status).toBe(429);
    expect(over.body.code).toBe('quota_exceeded');
    // deleting one makes room again
    const [one] = await adminSql<{ id: string }>(`select id from workflow_templates where workspace_id = '${own}' and name = 'first'`);
    expect((await as('alice').delete(`/v1/workspaces/${own}/workflow-templates/${one!.id}`)).status).toBe(204);
    expect((await as('alice').post(`/v1/workspaces/${own}/workflow-templates`).send({ versionId: v, name: 'one too many' })).status).toBe(201);
  });
});
