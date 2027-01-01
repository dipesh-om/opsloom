import type { GraphSpec } from '../support/factories';
import type { TypeSchema } from '@wb/types';
import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, adminTx } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, grantPermissionRole, makeForm, makeFormRaw, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { addStatusColumnForTest } from '../support/query-fixture';
import { dataSchemaOf } from '../support/physical';

const simpleSpec = (key: string): GraphSpec => ({
  key,
  states: [
    { key: 'start', name: 'Start', kind: 'initial' },
    { key: 'done', name: 'Done', kind: 'final' },
  ],
  transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
});

/** Draft workflow (API-built, Start → Done) for `ws`. */
async function newDraft(ws: string, key: string): Promise<{ workflowId: string; versionId: string; transitionId: string }> {
  const r = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key });
  expect(r.status).toBe(201);
  const versionId = r.body.versions[0].id as string;
  const g = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body;
  return { workflowId: r.body.id, versionId, transitionId: g.transitions[0].id };
}

const objSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const checkOutput: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] };

/** A function with one published version (real function routes), usable as a check. */
async function publishedCheckFunction(ws: string, key: string): Promise<{ functionId: string; versionId: string }> {
  const f = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key });
  expect(f.status).toBe(201);
  const d = (await as('alice').post(`/v1/functions/${f.body.id}/draft`)).body as { id: string };
  const saved = await as('alice')
    .put(`/v1/function-versions/${d.id}`)
    .send({ inputSchema: objSchema, outputSchema: checkOutput, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] });
  expect(saved.status).toBe(200);
  expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
  return { functionId: f.body.id, versionId: d.id };
}

/**
 * A published workflow whose only transition allows `roleKey` (K's access route), runs a function check and, with
 * `withForm`, has a form on the transition. The function and the form are published first, then the workflow through
 * `POST /v1/workflow-versions/:id/publish`, which pins them.
 */
async function publishedWithRoleAndPins(ws: string, key: string, roleKey: string, withForm = false): Promise<{ workflowId: string; versionId: string; formId?: string }> {
  await addRole(ws, roleKey, []);
  const wf = await newDraft(ws, key);
  const access = await as('alice').put(`/v1/transitions/${wf.transitionId}/access`).send({ allowedRoles: [roleKey], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] });
  expect(access.status).toBe(200);
  const fn = await publishedCheckFunction(ws, `fn_${key}`);
  const checks = [{ key: 'c1', label: 'Check', function: { functionId: fn.functionId, versionId: null, bindings: [] }, message: 'no', severity: 'block' }];
  expect((await as('alice').patch(`/v1/transitions/${wf.transitionId}`).send({ checks })).status).toBe(200);
  let formId: string | undefined;
  if (withForm) {
    const form = await makeFormRaw(ws, {});
    formId = form.id;
    await adminSql(`update public.forms set published_version_id = $3 where workspace_id = $1 and id = $2`, [ws, form.id, form.versionId]);
    expect((await as('alice').patch(`/v1/transitions/${wf.transitionId}`).send({ formId })).status).toBe(200);
  }
  const pub = await as('alice').post(`/v1/workflow-versions/${wf.versionId}/publish`);
  expect(pub.status).toBe(200);
  return { workflowId: wf.workflowId, versionId: wf.versionId, formId };
}

const numOrNull: TypeSchema = { type: ['number', 'null'], 'x-wb-type': 'number' };

describe('[workflows] definitions', () => {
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

  const createWf = async (key: string) => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key });
    expect(r.status).toBe(201);
    return r.body as { id: string; versions: { id: string }[] };
  };

  test('create makes draft v1 Start → Done', async () => {
    const w = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'po', name: 'PO' })).body;
    expect(w).toMatchObject({ key: 'po', name: 'PO', publishedVersionId: null, draftVersionId: w.versions[0].id, tableId: null });
    const g = (await as('alice').get(`/v1/workflow-versions/${w.versions[0].id}`)).body;
    expect(g.version.status).toBe('draft');
    expect(g.states.map((s: { key: string; kind: string }) => [s.key, s.kind])).toEqual([['start', 'initial'], ['done', 'final']]);
    expect(g.transitions.map((x: { key: string; fromStateKey: string; toStateKey: string }) => [x.key, x.fromStateKey, x.toStateKey])).toEqual([['finish', 'start', 'done']]);
    expect(g.binding).toBeNull();
  });

  test('duplicate key → 409 duplicate_key; carol (no design) → 403 missing_permission', async () => {
    expect((await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'po', name: 'x' })).body.code).toBe('duplicate_key');
    const c = await as('carol').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'q', name: 'x' });
    expect(c.status).toBe(403);
    expect(c.body.code).toBe('missing_permission');
  });

  test('the list is open to members, a never-published workflow detail is 404 for them (§6.2); PATCH needs design', async () => {
    const w = await createWf('listed');
    const list = await as('carol').get(`/v1/workspaces/${ws}/workflows`);
    expect(list.status).toBe(200);
    expect(list.body.map((x: { key: string }) => x.key)).not.toContain('listed'); // a never-published workflow is hidden from members
    expect((await as('alice').get(`/v1/workspaces/${ws}/workflows`)).body.map((x: { key: string }) => x.key)).toContain('listed');
    expect((await as('carol').get(`/v1/workflows/${w.id}`)).status).toBe(404);
    expect((await as('carol').patch(`/v1/workflows/${w.id}`).send({ name: 'Nope' })).body.code).toBe('missing_permission');
    const p = await as('alice').patch(`/v1/workflows/${w.id}`).send({ name: 'Renamed', description: 'd', correlationPath: 'order_id' });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ name: 'Renamed', description: 'd', correlationPath: 'order_id' });
  });

  test('can_design on workflow_access lets carol edit that workflow only', async () => {
    await grantPermissionRole(ws, 'carol', 'designer', []);
    const a = await createWf('open_wf');
    const b = await createWf('closed_wf');
    const grant = await as('alice').put(`/v1/workflows/${a.id}/access/designer`).send({ canStart: false, startCondition: null, canViewRuns: false, canDesign: true, canPublish: false });
    expect(grant.status).toBe(200);
    const okState = await as('carol').post(`/v1/workflow-versions/${a.versions[0].id}/states`).send({ key: 'mid', name: 'Mid', kind: 'normal' });
    expect(okState.status).toBe(201);
    const denied = await as('carol').post(`/v1/workflow-versions/${b.versions[0].id}/states`).send({ key: 'mid', name: 'Mid', kind: 'normal' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('missing_permission');
    expect((await as('carol').post(`/v1/workflows/${b.id}/draft`)).status).toBe(403);
    expect((await as('carol').patch(`/v1/workflows/${a.id}`).send({ name: 'By carol' })).status).toBe(200);
  });

  test('states: create, patch, delete; duplicate key and a second initial state are 409', async () => {
    const w = await createWf('states_wf');
    const v = w.versions[0].id;
    const created = await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'review', name: 'Review', kind: 'normal', position: { x: 10, y: 20 }, waitsForSignal: true, color: '#fff' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ key: 'review', kind: 'normal', position: { x: 10, y: 20 }, waitsForSignal: true, color: '#fff', versionId: v, signalUrl: null });
    expect((await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'review', name: 'Again', kind: 'normal' })).body.code).toBe('duplicate_key');
    const second = await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'other_start', name: 'S2', kind: 'initial' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('duplicate_key');
    expect(second.body.details).toEqual({ constraint: 'states_one_initial' });
    const patched = await as('alice').patch(`/v1/states/${created.body.id}`).send({ name: 'In review', waitsForSignal: false });
    expect(patched.body).toMatchObject({ key: 'review', name: 'In review', waitsForSignal: false, color: '#fff' });
    expect((await as('alice').delete(`/v1/states/${created.body.id}`)).status).toBe(204);
    const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
    expect(g.states.map((s: { key: string }) => s.key)).toEqual(['start', 'done']);
  });

  test('transitions: create, patch, delete; an unknown state key is invalid_definition', async () => {
    const w = await createWf('trans_wf');
    const v = w.versions[0].id;
    const c = await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'again', name: 'Again', fromStateKey: 'done', toStateKey: 'start', priority: 3, isAutomatic: true });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ key: 'again', fromStateKey: 'done', toStateKey: 'start', priority: 3, isAutomatic: true, readAs: 'actor', systemOnly: false, allowedRoles: [], checks: [], mappings: {}, formVersionId: null });
    const bad = await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'x', name: 'X', fromStateKey: 'start', toStateKey: 'nowhere' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_definition');
    expect(bad.body.details.problems).toEqual([{ level: 'error', code: 'unknown_state', message: expect.any(String), path: 'toStateKey' }]);
    const p = await as('alice').patch(`/v1/transitions/${c.body.id}`).send({ name: 'Back', toStateKey: 'done', checks: [{ key: 'k', label: 'K', rule: { '==': [1, 1] }, message: 'm', severity: 'warn' }] });
    expect(p.body).toMatchObject({ name: 'Back', toStateKey: 'done', checks: [expect.objectContaining({ key: 'k' })] });
    expect((await as('alice').delete(`/v1/transitions/${c.body.id}`)).status).toBe(204);
  });

  test('emitters and timers: create, patch, delete', async () => {
    const w = await createWf('em_wf');
    const v = w.versions[0].id;
    const em = await as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
      emitOn: 'state_enter', target: 'notify', config: { title: 'Hi' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, stateKey: 'done', position: 2,
    });
    expect(em.status).toBe(201);
    expect(em.body).toMatchObject({ emitOn: 'state_enter', target: 'notify', stateKey: 'done', position: 2, versionId: v });
    const emPatch = await as('alice').patch(`/v1/emitters/${em.body.id}`).send({ enabled: false, stateKey: 'start' });
    expect(emPatch.body).toMatchObject({ enabled: false, stateKey: 'start' });
    const tm = await as('alice').post(`/v1/workflow-versions/${v}/timers`).send({ key: 'nudge', stateKey: 'start', afterMinutes: 30, businessHours: false, action: 'notify', transitionKey: null, roles: ['admin'] });
    expect(tm.status).toBe(201);
    expect(tm.body).toMatchObject({ key: 'nudge', afterMinutes: 30, action: 'notify', roles: ['admin'], versionId: v });
    const reserved = await as('alice').post(`/v1/workflow-versions/${v}/timers`).send({ key: 'escalate:x', stateKey: 'start', afterMinutes: 30, businessHours: false, action: 'notify', transitionKey: null, roles: [] });
    expect(reserved.status).toBe(422);
    expect(reserved.body).toMatchObject({ code: 'invalid_definition', details: { problems: [expect.objectContaining({ path: 'key' })] } });
    expect((await as('alice').patch(`/v1/timers/${tm.body.id}`).send({ key: 'escalate:y' })).status).toBe(422);
    const tmPatch = await as('alice').patch(`/v1/timers/${tm.body.id}`).send({ afterMinutes: 45 });
    expect(tmPatch.body.afterMinutes).toBe(45);
    const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
    expect(g.emitters).toHaveLength(1);
    expect(g.timers).toHaveLength(1);
    expect((await as('alice').delete(`/v1/timers/${tm.body.id}`)).status).toBe(204);
    expect((await as('alice').delete(`/v1/emitters/${em.body.id}`)).status).toBe(204);
  });

  test('editing a published version → 409 workflow_locked', async () => {
    const { versionId } = await makeWorkflow(ws, 'alice', simpleSpec('locked'));
    const r = await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send({ key: 'x', name: 'X', kind: 'normal' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('workflow_locked');
    const g = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body;
    expect((await as('alice').patch(`/v1/states/${g.states[0].id}`).send({ name: 'Renamed' })).body.code).toBe('workflow_locked');
    expect((await as('alice').delete(`/v1/transitions/${g.transitions[0].id}`)).body.code).toBe('workflow_locked');
  });

  test('draft copies the published graph by keys, drops deleted role keys, unpins functions', async () => {
    const { workflowId } = await publishedWithRoleAndPins(ws, 'copy', 'temp_role');
    await adminSql(`delete from workspace_roles where workspace_id=$1 and key='temp_role'`, [ws]);
    const d = (await as('alice').post(`/v1/workflows/${workflowId}/draft`)).body;
    const g = (await as('alice').get(`/v1/workflow-versions/${d.id}`)).body;
    expect(d).toMatchObject({ version: 2, status: 'draft' });
    expect(g.states.map((s: { key: string }) => s.key).sort()).toEqual(['done', 'start']);
    expect(g.transitions[0].fromStateKey).toBe('start');
    expect(g.transitions[0].allowedRoles).toEqual([]);
    expect(g.transitions[0].checks[0].function.versionId).toBeNull();
    expect((await as('alice').post(`/v1/workflows/${workflowId}/draft`)).body.id).toBe(d.id); // one draft
    const detail = (await as('alice').get(`/v1/workflows/${workflowId}`)).body;
    expect(detail.draftVersionId).toBe(d.id);
    expect(detail.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
  });

  test('draft keeps surviving role keys and drops the form version pin', async () => {
    const { workflowId, formId } = await publishedWithRoleAndPins(ws, 'copy_keep', 'keeper', true);
    const d = (await as('alice').post(`/v1/workflows/${workflowId}/draft`)).body;
    const g = (await as('alice').get(`/v1/workflow-versions/${d.id}`)).body;
    expect(g.transitions[0]).toMatchObject({ allowedRoles: ['keeper'], formId, formVersionId: null });
  });

  test('concurrent POST /draft calls return the same draft', async () => {
    const { workflowId } = await publishedWithRoleAndPins(ws, 'concurrent', 'conc_role');
    const [a, b] = await Promise.all([as('alice').post(`/v1/workflows/${workflowId}/draft`), as('alice').post(`/v1/workflows/${workflowId}/draft`)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.id).toBe(b.body.id);
    const detail = (await as('alice').get(`/v1/workflows/${workflowId}`)).body;
    expect(detail.versions.filter((v: { status: string }) => v.status === 'draft')).toHaveLength(1);
  });

  test('a transition formId from another workspace is a 422 reference_missing', async () => {
    const other = (await makeWorkspace('alice')).id;
    const foreign = await makeFormRaw(other, {});
    const w = await createWf('xws_form');
    const g = (await as('alice').get(`/v1/workflow-versions/${w.versions[0].id}`)).body;
    const r = await as('alice').patch(`/v1/transitions/${g.transitions[0].id}`).send({ formId: foreign.id });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('reference_missing');
  });

  test('an entity of another workspace is 404 for a non-member', async () => {
    const w = await createWf('xws_state');
    const g = (await as('alice').get(`/v1/workflow-versions/${w.versions[0].id}`)).body;
    const outsider = await makeWorkspace('bob');
    expect(outsider.id).not.toBe(ws);
    // bob is not a member of `ws`: every route resolving the entity's workspace answers 404, never 403
    const st = await as('bob').patch(`/v1/states/${g.states[0].id}`).send({ name: 'Nope' });
    expect(st.status).toBe(404);
    expect(st.body.code).toBe('not_found');
    expect((await as('bob').get(`/v1/workflow-versions/${w.versions[0].id}`)).status).toBe(404);
  });

  test('a direct write to a published version under a tenant role hits the lock trigger (PT409 workflow_locked)', async () => {
    const { versionId } = await publishedWithRoleAndPins(ws, 'trigger_locked', 'trg_role');
    const alice = await adminSql<{ id: string }>(`select user_id as id from public.workspace_members where workspace_id = $1 and role = 'owner' limit 1`, [ws]);
    await expect(
      adminTx(async (q) => {
        await q(`set local role wb_app`);
        await q(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: alice[0].id, role: 'authenticated' })]);
        await q(`update public.states set name = 'sneaky' where workspace_id = $1 and version_id = $2`, [ws, versionId]);
      }),
    ).rejects.toMatchObject({ code: 'PT409', message: expect.stringContaining('workflow_locked') });
  });

  describe('mapping type checks', () => {
    let tId: string;
    let eId: string;
    let vId: string;
    beforeAll(async () => {
      const table = await makeTable(ws, 'alice', 'po_lines', [colReq('text', { key: 'name', required: true }), colReq('number', { key: 'qty' })]);
      const w = await createWf('typed');
      const v = w.versions[0].id;
      vId = v;
      const statusCol = await adminSql<{ id: string }>(`select id from public.data_columns where workspace_id = $1 and table_id = $2 and is_system limit 1`, [ws, table.id]);
      await adminSql(`insert into public.table_workflows (workspace_id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4)`, [ws, table.id, w.id, statusCol[0].id]);
      const inputSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { amount: numOrNull, note: { type: 'string', 'x-wb-type': 'text' } } };
      const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
      tId = g.transitions[0].id;
      const r = await as('alice').patch(`/v1/transitions/${tId}`).send({ inputSchema });
      expect(r.status).toBe(200);
      await adminSql(`insert into public.event_types (workspace_id, key, name, payload_schema) values ($1, 'po.paid', 'Paid', $2::jsonb)`, [
        ws,
        JSON.stringify({ type: 'object', 'x-wb-type': 'object', properties: { total: { type: 'number', 'x-wb-type': 'number' } }, required: ['total'] }),
      ]);
      const em = await as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
        emitOn: 'state_enter', target: 'event', config: { eventType: 'po.paid' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, stateKey: 'done',
      });
      expect(em.status).toBe(201);
      eId = em.body.id;
    });

    test('a transition mapping a nullable number into a required text column → 422 type_mismatch', async () => {
      const r = await as('alice').patch(`/v1/transitions/${tId}`).send({ mappings: { amount: { column: 'name' } } });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('type_mismatch');
      expect(r.body.details.boundary).toMatch(/^transition:/);
    });

    test('a compatible mapping saves (text into name, a column that does not exist is invalid_definition)', async () => {
      const ok = await as('alice').patch(`/v1/transitions/${tId}`).send({ mappings: { note: { column: 'name' } } });
      expect(ok.status).toBe(200);
      expect(ok.body.mappings).toEqual({ note: { column: 'name' } });
      const bad = await as('alice').patch(`/v1/transitions/${tId}`).send({ mappings: { note: { column: 'nope' } } });
      expect(bad.status).toBe(422);
      expect(bad.body.code).toBe('invalid_definition');
      expect(bad.body.details.problems).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_column', path: 'mappings.note' })]);
    });

    test('a mapped key the input schema does not declare is a type_mismatch', async () => {
      const r = await as('alice').patch(`/v1/transitions/${tId}`).send({ mappings: { ghost: { column: 'name' } } });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('type_mismatch');
    });

    test('an emitter payload mapping is checked against the event type schema', async () => {
      const unknown = await as('alice').patch(`/v1/emitters/${eId}`).send({ payloadMapping: { total: '$.nonsense.x' } });
      expect(unknown.status).toBe(422);
      expect(unknown.body.code).toBe('type_mismatch');
      expect(unknown.body.details.boundary).toMatch(/^emitter:/);
      const nullable = await as('alice').patch(`/v1/emitters/${eId}`).send({ payloadMapping: { total: '$.row.qty' } });
      expect(nullable.status).toBe(422); // qty is a nullable number column; total is required non-null
      expect(nullable.body.code).toBe('type_mismatch');
      const fine = await as('alice').patch(`/v1/emitters/${eId}`).send({ payloadMapping: { total: 4 } });
      expect(fine.status).toBe(200);
    });

    test('an emitter write-back to a column the table does not have is invalid_definition', async () => {
      const r = await as('alice').post(`/v1/workflow-versions/${vId}/emitters`).send({
        emitOn: 'transition', target: 'connector', config: { operation: 'x.y' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: { result: { column: 'nope' } }, transform: null, enabled: true, transitionKey: 'finish',
      });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_definition');
      expect(r.body.details.problems).toEqual([expect.objectContaining({ code: 'unknown_column', path: 'writeBack.result' })]);
    });
  });
  describe('validate', () => {
    const validate = (v: string, user: 'alice' | 'carol' = 'alice') => as(user).post(`/v1/workflow-versions/${v}/validate`);
    const codesOf = (body: { problems: { level: string; code: string }[] }) => body.problems.map((p) => `${p.level}:${p.code}`);

    test('failure policy: an unknown notify role is refused when written; an unknown fallback saves in the draft, then validate and publish refuse it', async () => {
      const w = await createWf('val_policy');
      const v = w.versions[0].id;
      const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
      const finish = g.transitions.find((x: { key: string }) => x.key === 'finish');
      const badRole = await as('alice').patch(`/v1/transitions/${finish.id}`).send({ onPrecheckFailure: { notify: ['ghost'] } });
      expect(badRole.status).toBe(422);
      expect(badRole.body).toMatchObject({ code: 'unknown_role' });
      const badEmitter = await as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
        emitOn: 'state_enter', target: 'notify', config: { title: 'Hi' }, condition: null, payloadMapping: {}, retry: null, onFailure: { notify: ['ghost'] }, writeBack: null, transform: null, enabled: true, stateKey: 'done',
      });
      expect(badEmitter.status).toBe(422);
      expect(badEmitter.body).toMatchObject({ code: 'unknown_role' });
      expect((await validate(v)).body).toEqual({ ok: true, problems: [] }); // nothing reached the draft
      // a fallback to a transition that does not exist yet is allowed in a draft (built in any order) but never publishes
      const ok = await as('alice').patch(`/v1/transitions/${finish.id}`).send({ onPrecheckFailure: { notify: ['admin'], fireTransition: 'later' } });
      expect(ok.status).toBe(200);
      const report = (await validate(v)).body;
      expect(report.ok).toBe(false);
      expect(report.problems).toEqual([expect.objectContaining({ level: 'error', code: 'unknown_fallback_transition', path: 'transitions.finish.onPrecheckFailure.fireTransition' })]);
      expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(422);
      await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'later', name: 'Later', fromStateKey: 'start', toStateKey: 'done' });
      expect((await validate(v)).body).toEqual({ ok: true, problems: [] });
    });

    test('design permission: a member without it gets 403; an unknown version 404', async () => {
      const w = await createWf('val_perm');
      const denied = await validate(w.versions[0].id, 'carol');
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('missing_permission');
      expect((await validate(randomUUID())).status).toBe(404);
    });

    test('a default draft is ok; warnings alone keep ok true; an error flips it', async () => {
      const w = await createWf('val_basic');
      const v = w.versions[0].id;
      expect((await validate(v)).body).toEqual({ ok: true, problems: [] });
      const island = await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'island', name: 'Island', kind: 'normal' });
      expect(island.status).toBe(201);
      const warnings = (await validate(v)).body;
      expect(codesOf(warnings)).toEqual(expect.arrayContaining(['warning:unreachable', 'warning:dead_end']));
      expect(warnings.ok).toBe(true);
      await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'back', name: 'Back', fromStateKey: 'done', toStateKey: 'start' });
      const bad = (await validate(v)).body;
      expect(bad.ok).toBe(false);
      expect(codesOf(bad)).toContain('error:final_has_exits');
    });

    test('roles, pre-calls against connector operations, unknown event types, unpublished forms and functions come from the database', async () => {
      const w = await createWf('val_env');
      const v = w.versions[0].id;
      const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
      const [conn] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'erp', 'ERP', 'https://x.test') returning id`, [ws]);
      await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, read_only) values ($1, $2, 'write', 'Write', false), ($1, $2, 'read', 'Read', true)`, [ws, conn.id]);
      const form = await makeFormRaw(ws, {});
      await adminSql(`update public.forms set published_version_id = null where workspace_id = $1 and id = $2`, [ws, form.id]);
      const [fn] = await adminSql<{ id: string }>(`insert into public.functions (workspace_id, key, name) values ($1, 'val_fn', 'val_fn') returning id`, [ws]);
      const checks = [{ key: 'c1', label: 'C', function: { functionId: fn.id, versionId: null, bindings: [] }, message: 'no', severity: 'block' }];
      const preCalls = [{ key: 'p1', operation: 'erp.write', inputs: {}, map: {}, pass: true, message: 'm', timeoutMs: 1000, maxAgeMinutes: 10 }];
      expect((await as('alice').patch(`/v1/transitions/${g.transitions[0].id}`).send({ checks, preCalls, formId: form.id })).status).toBe(200);
      // K's access route refuses unknown roles and attributes, so a stale definition (a role deleted later) is written raw
      await adminSql(`update public.transitions set allowed_roles = '{ghost}', condition = $3::jsonb where workspace_id = $1 and id = $2`, [
        ws,
        g.transitions[0].id,
        JSON.stringify({ '==': [{ var: 'actor.attributes.planet' }, 1] }),
      ]);
      const ev = await as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
        emitOn: 'state_enter', stateKey: 'done', target: 'event', config: { eventType: 'nope.evt' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true,
      });
      expect(ev.status).toBe(201);
      const r = (await validate(v)).body;
      expect(r.ok).toBe(false);
      expect(codesOf(r)).toEqual(
        expect.arrayContaining(['error:unknown_role', 'error:unknown_attribute', 'error:precall_not_read_only', 'error:form_unpublished', 'error:function_unpublished', 'error:unknown_event_type']),
      );
    });

    test('a bound workflow whose start or transition form belongs to another table is form_table_mismatch; its own table or no table is fine', async () => {
      const bound = await makeTable(ws, 'alice', 'fm_bound', [colReq('text', { key: 'name' })]);
      const other = await makeTable(ws, 'alice', 'fm_other', [colReq('text', { key: 'name' })]);
      const w = await makeWorkflow(ws, 'alice', { ...simpleSpec('val_form_table'), binding: { tableId: bound.id, statusColumn: { key: 'stage', label: 'Stage' } } });
      const own = await makeForm(ws, { tableId: bound.id, publish: true });
      const free = await makeForm(ws, { publish: true });
      const foreign = await makeForm(ws, { tableId: other.id, publish: true });
      const pin = async (startForm: string, stepForm: string): Promise<void> => {
        await adminTx(async (q) => {
          await q(`set local session_replication_role = replica`);
          await q(`update public.workflow_versions set start_form_id = $2 where id = $1`, [w.versionId, startForm]);
          await q(`update public.transitions set form_id = $2 where version_id = $1 and key = 'finish'`, [w.versionId, stepForm]);
        });
      };
      await pin(own.formId, free.formId);
      expect(codesOf((await validate(w.versionId)).body)).not.toContain('error:form_table_mismatch');
      await pin(foreign.formId, foreign.formId);
      const r = (await validate(w.versionId)).body;
      expect(r.problems).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'form_table_mismatch', path: 'startFormId' }), expect.objectContaining({ code: 'form_table_mismatch', path: 'transitions.finish.formId' })]),
      );
      expect(r.ok).toBe(false);
    });

    test('a signal invoker naming a missing transition is an error', async () => {
      const w = await createWf('val_signal');
      await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, mode, signal_transition_key) values ($1, $2, 'manual', 'signal', 'gone')`, [ws, w.id]);
      expect(codesOf((await validate(w.versions[0].id)).body)).toContain('error:signal_missing_transition');
    });

    test('emitter loop: an event emitter whose event starts another workflow that emits back is a warning with the path', async () => {
      const a = await createWf('loop_a');
      const b = await createWf('loop_b');
      const emitTo = (v: string, eventType: string) =>
        as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
          emitOn: 'state_enter', stateKey: 'done', target: 'event', config: { eventType }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true,
        });
      await adminSql(`insert into public.event_types (workspace_id, key, name) values ($1, 'loop.a', 'A'), ($1, 'loop.b', 'B')`, [ws]);
      await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, mode, config) values ($1, $2, 'event', 'start', '{"eventType":"loop.a"}'), ($1, $3, 'event', 'start', '{"eventType":"loop.b"}')`, [ws, b.id, a.id]);
      expect((await emitTo(a.versions[0].id, 'loop.a')).status).toBe(201);
      // B emits loop.b from its published version (other workflows count with their published version)
      expect((await emitTo(b.versions[0].id, 'loop.b')).status).toBe(201);
      const before = (await validate(a.versions[0].id)).body;
      expect(codesOf(before)).not.toContain('warning:emitter_loop'); // B is not published yet
      await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, b.versions[0].id]);
      await adminSql(`update public.workflows set published_version_id = $3 where workspace_id = $1 and id = $2`, [ws, b.id, b.versions[0].id]);
      const after = (await validate(a.versions[0].id)).body;
      expect(after.problems).toContainEqual(expect.objectContaining({ level: 'warning', code: 'emitter_loop', message: expect.stringContaining('loop_a → loop_b → loop_a') }));
      expect(after.ok).toBe(true);
    });

    describe('emitter loop edges', () => {
      const emitter = (v: string, target: 'event' | 'invoker', config: Record<string, unknown>, enabled = true) =>
        as('alice').post(`/v1/workflow-versions/${v}/emitters`).send({
          emitOn: 'state_enter', stateKey: 'done', target, config, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled,
        });
      const publish = async (w: { id: string; versions: { id: string }[] }) => {
        await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, w.versions[0].id]);
        await adminSql(`update public.workflows set published_version_id = $3 where workspace_id = $1 and id = $2`, [ws, w.id, w.versions[0].id]);
      };
      const invoker = async (wf: string, mode = 'start', enabled = true): Promise<string> =>
        (await adminSql<{ id: string }>(`insert into public.invokers (workspace_id, workflow_id, kind, mode, enabled) values ($1, $2, 'manual', $3, $4) returning id`, [ws, wf, mode, enabled]))[0].id;
      const loops = async (v: string) => codesOf((await validate(v)).body).includes('warning:emitter_loop');

      test('an emitter targeting an invoker (config.invokerId) closes a loop; a disabled emitter or invoker does not', async () => {
        const a = await createWf('lp_inv_a');
        const b = await createWf('lp_inv_b');
        const toB = await invoker(b.id);
        const toA = await invoker(a.id);
        expect((await emitter(a.versions[0].id, 'invoker', { invokerId: toB })).status).toBe(201);
        const back = await emitter(b.versions[0].id, 'invoker', { invokerId: toA });
        expect(back.status).toBe(201);
        await publish(b);
        const r = (await validate(a.versions[0].id)).body;
        expect(r.problems).toContainEqual(expect.objectContaining({ code: 'emitter_loop', message: expect.stringContaining('lp_inv_a → lp_inv_b → lp_inv_a') }));
        await adminSql(`update public.invokers set enabled = false where workspace_id = $1 and id = $2`, [ws, toA]);
        expect(await loops(a.versions[0].id)).toBe(false);
        await adminSql(`update public.invokers set enabled = true, mode = 'signal', signal_transition_key = 'finish' where workspace_id = $1 and id = $2`, [ws, toA]);
        expect(await loops(a.versions[0].id)).toBe(false); // a signal invoker does not start runs
      });

      test('a disabled emitter does not close a loop', async () => {
        const a = await createWf('lp_dis_a');
        const b = await createWf('lp_dis_b');
        const toB = await invoker(b.id);
        const toA = await invoker(a.id);
        expect((await emitter(a.versions[0].id, 'invoker', { invokerId: toB })).status).toBe(201);
        expect((await emitter(b.versions[0].id, 'invoker', { invokerId: toA }, false)).status).toBe(201);
        await publish(b);
        expect(await loops(a.versions[0].id)).toBe(false);
      });

      test('a self-loop (a workflow whose emitter starts itself) is reported', async () => {
        const a = await createWf('lp_self');
        await adminSql(`insert into public.event_types (workspace_id, key, name) values ($1, 'lp.self', 'Self')`, [ws]);
        await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, mode, config) values ($1, $2, 'event', 'start', '{"eventType":"lp.self"}')`, [ws, a.id]);
        expect((await emitter(a.versions[0].id, 'event', { eventType: 'lp.self' })).status).toBe(201);
        const r = (await validate(a.versions[0].id)).body;
        expect(r.problems).toContainEqual(expect.objectContaining({ code: 'emitter_loop', message: expect.stringContaining('lp_self → lp_self') }));
      });

      test('an event type with the same key in another workspace does not close the loop', async () => {
        const a = await createWf('lp_xws_a');
        const b = await createWf('lp_xws_b');
        await adminSql(`insert into public.event_types (workspace_id, key, name) values ($1, 'lp.x1', 'X1'), ($1, 'lp.x2', 'X2')`, [ws]);
        await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, mode, config) values ($1, $2, 'event', 'start', '{"eventType":"lp.x1"}')`, [ws, b.id]);
        expect((await emitter(a.versions[0].id, 'event', { eventType: 'lp.x1' })).status).toBe(201);
        expect((await emitter(b.versions[0].id, 'event', { eventType: 'lp.x2' })).status).toBe(201);
        await publish(b);
        // the only listener of lp.x2 lives in another workspace (its own workflow, same event key)
        const other = await makeWorkspace('bob');
        const [owf] = await adminSql<{ id: string }>(`insert into public.workflows (workspace_id, key, name) values ($1, 'lp_other', 'Other') returning id`, [other.id]);
        await adminSql(`insert into public.event_types (workspace_id, key, name) values ($1, 'lp.x2', 'X2')`, [other.id]);
        await adminSql(`insert into public.invokers (workspace_id, workflow_id, kind, mode, config) values ($1, $2, 'event', 'start', '{"eventType":"lp.x2"}')`, [other.id, owf.id]);
        expect(await loops(a.versions[0].id)).toBe(false);
      });
    });

    test('status_state_in_use: a state removed from the draft that a bound table row still holds', async () => {
      const table = await makeTable(ws, 'alice', 'held_rows', [colReq('text', { key: 'name' })]);
      const w = await createWf('val_status');
      const v = w.versions[0].id;
      const colId = await addStatusColumnForTest(table.id, 'stage', ['start', 'done', 'review']);
      await adminSql(`update public.data_columns set status_workflow_id = $3 where workspace_id = $1 and id = $2`, [ws, colId, w.id]);
      await adminSql(`insert into public.table_workflows (workspace_id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4)`, [ws, table.id, w.id, colId]);
      const [phys] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where id = $1`, [colId]);
      const [tbl] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [table.id]);
      const schema = dataSchemaOf(ws);
      const ins = async (state: string) => adminSql(`insert into ${schema}."${tbl.physical_name}" ("${phys.physical_name}") values ($1)`, [state]);
      await ins('review');
      await ins('review');
      await ins('start');
      const r = (await validate(v)).body;
      expect(r.ok).toBe(false);
      expect(r.problems).toContainEqual(expect.objectContaining({ level: 'error', code: 'status_state_in_use', path: 'states.review', message: expect.stringContaining('2 rows') }));
      // adding the state back clears it
      expect((await as('alice').post(`/v1/workflow-versions/${v}/states`).send({ key: 'review', name: 'Review', kind: 'normal' })).status).toBe(201);
      expect(codesOf((await validate(v)).body)).not.toContain('error:status_state_in_use');
    });
  });
});
