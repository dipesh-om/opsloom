// Bulk transition with ONE shared form: a transition marked `bulk_capable` is fired on many rows with the same form values.
// Fixture: orders bound to a workflow (submitted -approve_form-> approved). `approve_form` is backed by a form with a required
// `note` and an optional `amount`; erin (approver, edit scope region = south) fires it.
import { randomUUID } from 'node:crypto';
import type { BulkTransitionResult, FormDefinition, TableMeta } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeForm, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

const formOf = (fields: unknown[]): FormDefinition => ({
  schema_version: 3,
  settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
  sections: [{ id: 's1', title: '', description: null, columns: 1, visible_if: null, fields: fields as never }],
  actions: [],
});

describe('[engine] bulk transitions with one shared form', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let stageColumnId: string;
  let flow: WorkflowFixture;
  const runOf: Record<string, string> = {};
  const rowOf: Record<string, string> = {};

  const mk = async (key: string, region = 'south'): Promise<void> => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: `Order ${key}`, region, stage: 'submitted' } }]);
    rowOf[key] = rowId;
    runOf[key] = (await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId, statusColumnId: stageColumnId, stateKey: 'submitted' })).id;
  };
  const stateOf = async (key: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runOf[key]]))[0].key;
  const historyOf = async (key: string): Promise<{ input: Record<string, unknown> | null }[]> =>
    adminSql<{ input: Record<string, unknown> | null }>(`select input from run_history where run_id = $1 and kind = 'transition' order by created_at`, [runOf[key]]);
  const bulk = (user: SeedUser, transition: string, keys: string[], extra: Record<string, unknown> = {}, idem = `k-${randomUUID()}`) =>
    as(user)
      .post(`/v1/tables/${orders.table.id}/transitions/${transition}/bulk`)
      .set('idempotency-key', idem)
      .send({ workflowId: flow.id, rowIds: keys.map((k) => rowOf[k]), ...extra });

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', erin: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);
    orders = await makeAccessTable(ws, 'orders', { stage: 'status', region: 'text', name: 'text' });
    stageColumnId = orders.columnsByKey.get('stage')!.id;
    await setGrant(ws, orders.table.id, 'approver', ['view', 'edit'], { edit: { '==': [{ var: 'row.region' }, 'south'] } });
    // a draft version, so the transitions can take their forms; published below
    flow = await makeWorkflowFixture(ws, {
      status: 'draft',
      states: ['draft', 'submitted', 'approved'],
      transitions: [
        { key: 'approve_form', allowedRoles: ['approver'], from: 'submitted', to: 'approved' },
        { key: 'approve_closed', allowedRoles: ['approver'], from: 'submitted', to: 'approved' },
      ],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    const form = await makeForm(ws, { publish: true, definition: formOf([{ key: 'note', type: 'text', required: true }, { key: 'amount', type: 'number' }]) });
    await adminSql(`update public.transitions set form_id = $2, form_version_id = $3, bulk_capable = true where version_id = $1 and key = 'approve_form'`, [flow.versionId, form.formId, form.versionId]);
    await adminSql(`update public.transitions set form_id = $2, form_version_id = $3 where version_id = $1 and key = 'approve_closed'`, [flow.versionId, form.formId, form.versionId]);
    await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where id = $1`, [flow.versionId]);
    await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [flow.id, flow.versionId]);
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('every row moves with the shared values, and each row history carries them', async () => {
    await mk('a1');
    await mk('a2');
    const r = await bulk('erin', 'approve_form', ['a1', 'a2'], { input: { note: 'checked', amount: 5 } });
    expect(r.status).toBe(200);
    expect((r.body as BulkTransitionResult).failed).toEqual([]);
    expect((r.body as BulkTransitionResult).fired).toHaveLength(2);
    for (const k of ['a1', 'a2']) {
      expect(await stateOf(k)).toBe('approved');
      expect((await historyOf(k)).map((h) => h.input)).toEqual([{ note: 'checked', amount: 5 }]);
    }
  });

  test('a required field left empty refuses the whole batch before any row moves', async () => {
    await mk('e1');
    await mk('e2');
    const r = await bulk('erin', 'approve_form', ['e1', 'e2'], { input: { amount: 5 } });
    expect(r.status).toBe(422);
    expect(r.body.error?.code ?? r.body.code).toBe('invalid_form');
    for (const k of ['e1', 'e2']) {
      expect(await stateOf(k)).toBe('submitted');
      expect(await historyOf(k)).toEqual([]);
    }
  });

  test('a row edited since it was loaded is refused alone; the others move with the shared values', async () => {
    await mk('v1');
    await mk('v2');
    const r = await bulk('erin', 'approve_form', ['v1', 'v2'], { input: { note: 'ok' }, expectedVersions: { [rowOf.v1]: 999 } });
    const body = r.body as BulkTransitionResult;
    expect(body.failed.map((f) => [f.rowId, f.code])).toEqual([[rowOf.v1, 'row_changed']]);
    expect(body.fired.map((f) => f.rowId)).toEqual([rowOf.v2]);
    expect(await stateOf('v1')).toBe('submitted');
    expect((await historyOf('v2')).map((h) => h.input)).toEqual([{ note: 'ok', amount: null }]);
  });

  test('repeating the request with the same key moves nothing twice', async () => {
    await mk('r1');
    await mk('r2');
    const key = `again-${randomUUID()}`;
    const send = () => bulk('erin', 'approve_form', ['r1', 'r2'], { input: { note: 'once' } }, key);
    expect(((await send()).body as BulkTransitionResult).fired).toHaveLength(2);
    const again = await send();
    expect(again.status).toBe(200);
    expect((again.body as BulkTransitionResult).fired.map((f) => f.runId).sort()).toEqual([runOf.r1, runOf.r2].sort());
    for (const k of ['r1', 'r2']) expect(await historyOf(k)).toHaveLength(1);
  });

  test('a transition with a form that is not bulk-capable is refused per row', async () => {
    await mk('n1');
    const r = await bulk('erin', 'approve_closed', ['n1'], { input: { note: 'x' } });
    const body = r.body as BulkTransitionResult;
    expect(body.fired).toEqual([]);
    expect(body.failed.map((f) => f.code)).toEqual(['validation_failed']);
    expect(await stateOf('n1')).toBe('submitted');
  });

  test('a form with a per-row field cannot be marked bulk-capable', async () => {
    const photoForm = await makeForm(ws, { definition: formOf([{ key: 'note', type: 'text' }, { key: 'pic', type: 'file' }]) });
    const draft = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: [] }] });
    const id = draft.transitions.go;
    const bad = await as('bob').patch(`/v1/transitions/${id}`).send({ formId: photoForm.formId, bulkCapable: true });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain('pic');
    const ok = await as('bob').patch(`/v1/transitions/${id}`).send({ formId: photoForm.formId });
    expect(ok.status).toBe(200);
    const again = await as('bob').patch(`/v1/transitions/${id}`).send({ bulkCapable: true });
    expect(again.status).toBe(422);
    expect((await adminSql<{ b: boolean }>(`select bulk_capable b from transitions where id = $1`, [id]))[0].b).toBe(false);
  });

  test('a row the member cannot edit in this run is refused alone; the shared form still moves the others', async () => {
    await mk('s1', 'south');
    await mk('o1', 'north'); // erin edits south only
    const r = await bulk('erin', 'approve_form', ['s1', 'o1'], { input: { note: 'scoped' } });
    const body = r.body as BulkTransitionResult;
    expect(body.fired.map((f) => f.rowId)).toEqual([rowOf.s1]);
    expect(body.failed.map((f) => f.rowId)).toEqual([rowOf.o1]);
    expect(await stateOf('o1')).toBe('submitted');
    expect(await stateOf('s1')).toBe('approved');
  });

  test('editing a published bulk-capable transition (a new draft) keeps it bulk-capable through publish', async () => {
    const d = await as('alice').post(`/v1/workflows/${flow.id}/draft`).send({});
    expect(d.status).toBe(200);
    const draftId = (d.body as { id: string }).id;
    // the fixture workflow has no final state (publish needs one); make the draft's last state final
    await adminSql(`update public.states set kind = 'final' where version_id = $1 and key = 'approved'`, [draftId]);
    const flagOf = async (): Promise<boolean> =>
      (await adminSql<{ b: boolean }>(`select bulk_capable b from public.transitions where version_id = $1 and key = 'approve_form'`, [draftId]))[0].b;
    expect(await flagOf()).toBe(true);
    const pub = await as('alice').post(`/v1/workflow-versions/${draftId}/publish`).send({});
    expect(pub.status).toBe(200);
    expect(await flagOf()).toBe(true);
  });

  test('a bulk-capable flag with a per-row field is refused at create and at publish', async () => {
    const photoForm = await makeForm(ws, { publish: true, definition: formOf([{ key: 'pic', type: 'file' }]) });
    const draft = await makeWorkflowFixture(ws, { status: 'draft', states: ['draft', 'done'], transitions: [{ key: 'go', allowedRoles: [], from: 'draft', to: 'done' }] });
    await adminSql(`update public.states set kind = 'final' where version_id = $1 and key = 'done'`, [draft.versionId]); // publish needs a final state
    const problemCodes = (body: unknown): string[] => ((body as { details?: { problems?: { code: string }[] } }).details?.problems ?? []).map((p) => p.code);
    const created = await as('bob')
      .post(`/v1/workflow-versions/${draft.versionId}/transitions`)
      .send({ key: 'snap', name: 'Snap', fromStateKey: 'draft', toStateKey: 'done', formId: photoForm.formId, bulkCapable: true });
    expect(created.status).toBe(422);
    expect(problemCodes(created.body)).toContain('bulk_capable_per_row_field');
    // a row written behind the API's back (an old draft) is still refused when the version is published
    await adminSql(`update public.transitions set form_id = $2, form_version_id = $3, bulk_capable = true where version_id = $1 and key = 'go'`, [draft.versionId, photoForm.formId, photoForm.versionId]);
    const pub = await as('bob').post(`/v1/workflow-versions/${draft.versionId}/publish`).send({});
    expect(pub.status).toBe(422);
    expect(problemCodes(pub.body)).toContain('bulk_capable_per_row_field');
  });
});
