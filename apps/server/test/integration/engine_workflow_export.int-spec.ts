import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { adminSql } from '../support/db';
import { as } from '../support/http';

describe('[workflows] export / import', () => {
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

  const graphOf = async (versionId: string) => (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body;

  /** A draft with an extra state, a transition with roles and an emitter whose config holds a secret. */
  async function sourceWorkflow(key = 'exp_src') {
    const w = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: 'Source' })).body;
    const v = w.versions[0].id as string;
    expect((await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'review', name: 'Review', kind: 'normal' })).status).toBe(201);
    const tr = await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' });
    expect(tr.status).toBe(201);
    const em = await as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
      emitOn: 'state_enter', target: 'notify', config: { title: 'Hi', apiKey: 'sk-live-123', url: 'https://hooks.example.test/services/T0/B0/XXXXXXXXXXXXXXXXXXXXXXXX?token=abc' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, stateKey: 'review', position: 0,
    });
    expect(em.status).toBe(201);
    return { workflowId: w.id as string, versionId: v };
  }

  test('export has no ids, is keyed and masks secrets; import recreates the graph as draft v1', async () => {
    const src = await sourceWorkflow();
    const res = await as('alice').get(`/v1/workflow-versions/${src.versionId}/export`);
    expect(res.status).toBe(200);
    const doc = res.body;
    expect(doc).toMatchObject({ format: 'wb.workflow', formatVersion: 1, workflow: { key: 'exp_src' } });
    expect(doc.states.map((s: { key: string }) => s.key).sort()).toEqual(['done', 'review', 'start']);
    expect(doc.transitions.find((x: { key: string }) => x.key === 'submit')).toMatchObject({ fromStateKey: 'start', toStateKey: 'review' });
    expect(JSON.stringify(doc)).not.toContain('sk-live-123');
    expect(JSON.stringify(doc)).not.toContain('XXXXXXXXXXXX');
    expect(JSON.stringify(doc)).not.toContain('abc');
    expect(JSON.stringify(doc)).not.toContain(ws);

    // same workspace, taken key → 409; new key → a new workflow with the same graph
    const clash = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc });
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('duplicate_key');
    const copy = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'exp_copy', name: 'Copy' });
    expect(copy.status).toBe(201);
    expect(copy.body.workflow).toMatchObject({ key: 'exp_copy', name: 'Copy', publishedVersionId: null });
    expect(copy.body.maskedPaths).toEqual(expect.arrayContaining(['emitters.0.config.apiKey']));
    const copyVersion = copy.body.workflow.versions[0].id as string;
    const g = await graphOf(copyVersion);
    expect(g.version).toMatchObject({ version: 1, status: 'draft' });
    expect(g.states.map((s: { key: string }) => s.key).sort()).toEqual(['done', 'review', 'start']);
    expect(g.transitions.map((x: { key: string }) => x.key).sort()).toEqual(['finish', 'submit']);
    expect(g.emitters).toHaveLength(1);
    // its secret was masked in the document, so the imported emitter stays off until the value is filled in
    expect(g.emitters[0]).toMatchObject({ stateKey: 'review', target: 'notify', enabled: false });

    // an exported copy of the copy equals the original document except for the workflow identity
    const again = (await as('alice').get(`/v1/workflow-versions/${copyVersion}/export`)).body;
    // (the copy's emitter is off, see above)
    expect({ ...again, workflow: doc.workflow, emitters: again.emitters.map((e: object) => ({ ...e, enabled: true })) }).toEqual(doc);
  });

  test('import into another workspace works; a member without design cannot export or import; outsiders get 404', async () => {
    const src = await sourceWorkflow('exp_src2');
    const doc = (await as('alice').get(`/v1/workflow-versions/${src.versionId}/export`)).body;
    expect((await as('bob').post(`/v1/workspaces/${other}/workflows/import`).send({ document: doc })).status).toBe(201);
    expect((await as('carol').get(`/v1/workflow-versions/${src.versionId}/export`)).status).toBe(403);
    const c = await as('carol').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'carol_wf' });
    expect(c.status).toBe(403);
    expect(c.body.code).toBe('missing_permission');
    expect((await as('bob').get(`/v1/workflow-versions/${src.versionId}/export`)).status).toBe(404);
    // an outsider cannot import into a workspace they are not in
    expect((await as('bob').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'sneaky' })).status).toBe(404);
  });

  test('a malformed document is rejected: wrong format, dangling key', async () => {
    const src = await sourceWorkflow('exp_src3');
    const doc = (await as('alice').get(`/v1/workflow-versions/${src.versionId}/export`)).body;
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: { ...doc, format: 'nope' }, key: 'bad1' })).status).toBe(422);
    const badKind = { ...doc, states: [{ ...doc.states[0], kind: 'bogus' }, ...doc.states.slice(1)] };
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: badKind, key: 'bad3' })).status).toBe(422);
    const badEmit = { ...doc, emitters: [{ ...doc.emitters[0], emitOn: 'enter' }] };
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: badEmit, key: 'bad4' })).status).toBe(422);
    const dangling = { ...doc, transitions: [{ ...doc.transitions[0], toStateKey: 'ghost' }] };
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: dangling, key: 'bad2' })).status).toBe(422);
  });

  test('a masked value left in the imported graph blocks validate and publish; filling it in clears the error', async () => {
    const src = await sourceWorkflow('exp_src4');
    const doc = (await as('alice').get(`/v1/workflow-versions/${src.versionId}/export`)).body;
    // an enabled emitter and a pre-call whose export was masked
    const enabledMasked = { ...doc, emitters: [{ ...doc.emitters[0], enabled: true, config: { title: 'Hi', token: '•••' } }] };
    const imp = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: enabledMasked, key: 'exp_masked' });
    expect(imp.status).toBe(201);
    expect(imp.body.maskedPaths).toEqual(['emitters.0.config.token']);
    const v = imp.body.workflow.versions[0].id as string;
    const emitterId = (await graphOf(v)).emitters[0].id as string;
    expect((await graphOf(v)).emitters[0].enabled).toBe(false); // imported off
    const warn = (await as('alice').post(`/v1/workflow-versions/${v}/validate`)).body;
    expect(warn.problems.find((p: { code: string }) => p.code === 'masked_value')).toMatchObject({ level: 'warning' });
    // switching it on makes the leftover mask an error
    expect((await as('alice').patch(`/v1/emitters/${emitterId}`).send({ enabled: true })).status).toBe(200);
    const rep = (await as('alice').post(`/v1/workflow-versions/${v}/validate`)).body;
    expect(rep.ok).toBe(false);
    expect(rep.problems.find((p: { code: string }) => p.code === 'masked_value')).toMatchObject({ level: 'error' });
    expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(422);
    // fill the value in
    expect((await as('alice').patch(`/v1/emitters/${emitterId}`).send({ config: { title: 'Hi', token: 'real' } })).status).toBe(200);
    expect((await as('alice').post(`/v1/workflow-versions/${v}/validate`)).body.problems.find((p: { code: string }) => p.code === 'masked_value')).toBeUndefined();
  });

  test('function and table refs travel by key and resolve in the target workspace; a missing one is reported and validate fails', async () => {
    const src = await sourceWorkflow('exp_src5');
    const doc = (await as('alice').get(`/v1/workflow-versions/${src.versionId}/export`)).body;
    const withRef = {
      ...doc,
      transitions: doc.transitions.map((t: { key: string }) =>
        t.key === 'submit' ? { ...t, checks: [{ key: 'c1', label: 'C', function: { functionId: 'no_such_fn', versionId: null, bindings: [{ name: 'rows', kind: 'query', table: 'no_such_table' }] }, message: 'no', severity: 'block' }] } : t),
    };
    const imp = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: withRef, key: 'exp_ref' });
    expect(imp.status).toBe(201);
    expect(imp.body.unresolved).toEqual(["function 'no_such_fn'", "table 'no_such_table'"]);
    const rep = (await as('alice').post(`/v1/workflow-versions/${imp.body.workflow.versions[0].id}/validate`)).body;
    expect(rep.ok).toBe(false);
  });

  test('import reports the role keys and forms it dropped', async () => {
    const src = await sourceWorkflow('exp_src7');
    const doc = (await as('alice').get(`/v1/workflow-versions/${src.versionId}/export`)).body;
    doc.transitions[0].allowedRoles = ['no_such_role'];
    doc.transitions[0].formKey = 'no_such_form';
    const imp = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'exp_drop' });
    expect(imp.status).toBe(201);
    expect(imp.body.dropped).toEqual(["form 'no_such_form'", "role 'no_such_role'"]);
    const g = await graphOf(imp.body.workflow.versions[0].id);
    expect(g.transitions.find((x: { key: string }) => x.key === doc.transitions[0].key)).toMatchObject({ allowedRoles: [], formId: null });
  });

  test('export and import leave audit entries', async () => {
    const src = await sourceWorkflow('exp_src6');
    const doc = (await as('alice').get(`/v1/workflow-versions/${src.versionId}/export`)).body;
    const imp = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'exp_aud' });
    expect(imp.status).toBe(201);
    const rows = await adminSql<{ action: string; target_id: string; data: Record<string, unknown> }>(
      `select action, target_id, data from audit_log where workspace_id = $1 and action in ('workflow.exported','workflow.imported') order by created_at, id`,
      [ws],
    );
    const exported = rows.find((r) => r.action === 'workflow.exported' && r.target_id === src.versionId);
    expect(exported?.data).toMatchObject({ key: 'exp_src6' });
    const imported = rows.find((r) => r.action === 'workflow.imported' && r.target_id === imp.body.workflow.id);
    expect(imported?.data).toMatchObject({ key: 'exp_aud', states: doc.states.length, transitions: doc.transitions.length });
    expect(JSON.stringify(rows)).not.toContain('sk-live-123');
  });
});
