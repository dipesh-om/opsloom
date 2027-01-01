import { createTestApp, type TestApp } from '../support/app';
import { addRole, dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[workflows] state assignee rule (SP3-00 R9-0: stored, validated, copied, exported; no behaviour)', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const rule = { kind: 'role', roleKey: 'owner', onEmpty: { kind: 'unassigned' } };

  /** A draft start -> review -> done, `review` carrying `assigneeRule`. */
  async function workflow(key: string, assigneeRule: unknown = rule) {
    const w = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key })).body;
    const v = w.versions[0].id as string;
    const st = await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'review', name: 'Review', kind: 'normal', assigneeRule });
    expect(st.status).toBe(201);
    expect((await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' })).status).toBe(201);
    expect((await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'wrap_up', name: 'Wrap up', fromStateKey: 'review', toStateKey: 'done' })).status).toBe(201);
    return { workflowId: w.id as string, versionId: v, stateId: st.body.id as string, state: st.body };
  }
  const stateOf = async (versionId: string, key = 'review') =>
    ((await as('alice').get(`/v1/workflow-versions/${versionId}`)).body.states as { key: string; assigneeRule: unknown }[]).find((s) => s.key === key);

  test('a state stores its rule and returns it; a state without one returns null; PATCH changes and clears it', async () => {
    const w = await workflow('ar_basic');
    expect(w.state.assigneeRule).toEqual(rule);
    expect((await stateOf(w.versionId, 'start'))?.assigneeRule).toBeNull();
    const patched = await as('alice').patch(`/v1/states/${w.stateId}`).send({ assigneeRule: { kind: 'role', roleKey: 'owner', onEmpty: { kind: 'role', roleKey: 'owner' } } });
    expect(patched.status).toBe(200);
    expect((await stateOf(w.versionId))?.assigneeRule).toEqual({ kind: 'role', roleKey: 'owner', onEmpty: { kind: 'role', roleKey: 'owner' } });
    expect((await as('alice').patch(`/v1/states/${w.stateId}`).send({ assigneeRule: null })).status).toBe(200);
    expect((await stateOf(w.versionId))?.assigneeRule).toBeNull();
  });

  test('a malformed rule is refused on write: unknown kind, missing or extra field, extra key', async () => {
    const w = await workflow('ar_shape', null);
    for (const bad of [
      { kind: 'nobody', roleKey: 'owner', onEmpty: { kind: 'unassigned' } },
      { kind: 'role', onEmpty: { kind: 'unassigned' } },
      { kind: 'role', roleKey: 'owner', columnKey: 'x', onEmpty: { kind: 'unassigned' } },
      { kind: 'column', roleKey: 'owner', onEmpty: { kind: 'unassigned' } },
      { kind: 'role', roleKey: 'owner' },
      { kind: 'role', roleKey: 'a'.repeat(60), onEmpty: { kind: 'unassigned' } },
      { kind: 'column', columnKey: 'Not A Key', onEmpty: { kind: 'unassigned' } },
      { kind: 'role', roleKey: 'owner', onEmpty: { kind: 'role', roleKey: 'x' } },
      { kind: 'role', roleKey: 'owner', onEmpty: { kind: 'unassigned' }, extra: 1 },
    ]) {
      const r = await as('alice').patch(`/v1/states/${w.stateId}`).send({ assigneeRule: bad });
      expect(r.status).toBe(422);
    }
    expect((await stateOf(w.versionId))?.assigneeRule).toBeNull();
  });

  test('validate and publish refuse an unknown role, a column rule without a bound table and round_robin; a clean rule publishes', async () => {
    const check = async (assigneeRule: unknown, path: string) => {
      const w = await workflow(`ar_v_${path.replace(/\W/g, '_')}_${Math.floor(Math.random() * 1e6)}`, assigneeRule);
      const report = (await as('alice').post(`/v1/workflow-versions/${w.versionId}/validate`)).body;
      expect(report.problems).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'error', path })]));
      expect((await as('alice').post(`/v1/workflow-versions/${w.versionId}/publish`)).status).toBe(422);
    };
    await check({ kind: 'role', roleKey: 'ghost', onEmpty: { kind: 'unassigned' } }, 'states.review.assigneeRule.roleKey');
    await check({ kind: 'column', columnKey: 'owner', onEmpty: { kind: 'unassigned' } }, 'states.review.assigneeRule.kind');
    await check({ kind: 'round_robin', roleKey: 'owner', onEmpty: { kind: 'unassigned' } }, 'states.review.assigneeRule.kind');
    const ok = await workflow('ar_ok');
    expect((await as('alice').post(`/v1/workflow-versions/${ok.versionId}/publish`)).status).toBe(200);
  });

  test('a new draft of a published workflow keeps the rule; the diff shows a change of it', async () => {
    const w = await workflow('ar_copy');
    expect((await as('alice').post(`/v1/workflow-versions/${w.versionId}/publish`)).status).toBe(200);
    const draft = await as('alice').post(`/v1/workflows/${w.workflowId}/draft`);
    expect(draft.status).toBe(200);
    const dv = draft.body.id as string;
    expect((await stateOf(dv))?.assigneeRule).toEqual(rule);
    const ds = ((await as('alice').get(`/v1/workflow-versions/${dv}`)).body.states as { id: string; key: string }[]).find((s) => s.key === 'review')!;
    expect((await as('alice').patch(`/v1/states/${ds.id}`).send({ assigneeRule: null })).status).toBe(200);
    const diff = await as('alice').get(`/v1/workflow-versions/${dv}/diff?against=${w.versionId}`);
    expect(diff.status).toBe(200);
    expect(JSON.stringify(diff.body.diff.states.changed.review)).toContain('assigneeRule');
  });

  test('export carries the rule and import restores it; a document without the field imports as no rule; an unknown role is reported as dropped', async () => {
    const w = await workflow('ar_exp');
    const doc = (await as('alice').get(`/v1/workflow-versions/${w.versionId}/export`)).body;
    expect(doc.states.find((s: { key: string }) => s.key === 'review').assigneeRule).toEqual(rule);
    const imp = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'ar_exp_copy' });
    expect(imp.status).toBe(201);
    expect((await stateOf(imp.body.workflow.versions[0].id))?.assigneeRule).toEqual(rule);

    const old = JSON.parse(JSON.stringify(doc));
    for (const s of old.states) delete s.assigneeRule;
    const imp2 = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: old, key: 'ar_exp_old' });
    expect(imp2.status).toBe(201);
    expect((await stateOf(imp2.body.workflow.versions[0].id))?.assigneeRule).toBeNull();

    doc.states.find((s: { key: string }) => s.key === 'review').assigneeRule = { kind: 'role', roleKey: 'no_such_role', onEmpty: { kind: 'unassigned' } };
    const imp3 = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'ar_exp_drop' });
    expect(imp3.status).toBe(201);
    expect(imp3.body.dropped).toEqual(["role 'no_such_role'"]);
    // dropped means dropped: nothing of it is stored
    expect((await stateOf(imp3.body.workflow.versions[0].id))?.assigneeRule).toBeNull();
    // an unknown fallback role only: the rule stays, onEmpty becomes unassigned
    doc.states.find((s: { key: string }) => s.key === 'review').assigneeRule = { kind: 'role', roleKey: 'owner', onEmpty: { kind: 'role', roleKey: 'no_such_role' } };
    const imp4 = await as('alice').post(`/v1/workspaces/${ws}/workflows/import`).send({ document: doc, key: 'ar_exp_drop2' });
    expect(imp4.status).toBe(201);
    expect(imp4.body.dropped).toEqual(["role 'no_such_role'"]);
    expect((await stateOf(imp4.body.workflow.versions[0].id))?.assigneeRule).toEqual({ kind: 'role', roleKey: 'owner', onEmpty: { kind: 'unassigned' } });
  });

  test('a member without design permission cannot set a rule', async () => {
    const w = await workflow('ar_perm', null);
    const r = await as('carol').patch(`/v1/states/${w.stateId}`).send({ assigneeRule: rule });
    expect([403, 404]).toContain(r.status);
    expect((await stateOf(w.versionId))?.assigneeRule).toBeNull();
  });

  test('a rollback to an archived version whose rule names a since-deleted role stores the cleaned rule', async () => {
    await addRole(ws, 'approver', []);
    await addRole(ws, 'fallback', []);
    const gone = (key: string, onEmpty: unknown) => ({ kind: 'role', roleKey: key, onEmpty });
    for (const [name, rule, expected] of [
      ['ar_rb1', gone('approver', { kind: 'unassigned' }), null],
      ['ar_rb2', gone('owner', { kind: 'role', roleKey: 'fallback' }), gone('owner', { kind: 'unassigned' })],
    ] as const) {
      const w = await workflow(name, rule);
      expect((await as('alice').post(`/v1/workflow-versions/${w.versionId}/publish`)).status).toBe(200);
      const d2 = (await as('alice').post(`/v1/workflows/${w.workflowId}/draft`)).body.id as string;
      const s2 = ((await as('alice').get(`/v1/workflow-versions/${d2}`)).body.states as { id: string; key: string }[]).find((x) => x.key === 'review')!;
      expect((await as('alice').patch(`/v1/states/${s2.id}`).send({ assigneeRule: null })).status).toBe(200);
      expect((await as('alice').post(`/v1/workflow-versions/${d2}/publish`)).status).toBe(200); // v1 is archived now
      for (const r of ['approver', 'fallback']) expect([204, 409]).toContain((await as('alice').delete(`/v1/workspaces/${ws}/roles/${r}`)).status);
      const rb = await as('alice').post(`/v1/workflow-versions/${w.versionId}/rollback`);
      expect(rb.status).toBe(201);
      expect((await stateOf(rb.body.id as string))?.assigneeRule).toEqual(expected);
      await addRole(ws, 'approver', []);
      await addRole(ws, 'fallback', []);
    }
  });
});
