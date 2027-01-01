import { randomUUID } from 'node:crypto';
import type { ColumnDTO, TableDTO, TypeSchema } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { BindingsService } from '../../src/modules/engine/bindings.service';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';
import { StartRunService } from '../../src/modules/engine/pipeline/start-run.service';
import { RUN_SUMMARY, type RunSummaryPort } from '../../src/modules/rows/ports';
import { createTestApp, type TestApp } from '../support/app';
import { type BindingFixture, makeBindingFixture } from '../support/binding-fixture';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, grantPermissionRole, makeFormRaw, makeTable, makeWorkspace, setColumnLevel, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';
import { dataSchemaOf } from '../support/physical';

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
/** The output contract of a check function. */
const checkOut: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] };

describe('[workflows] publish and bindings', () => {
  let t: TestApp;
  let ws: string;
  let vendors: string;

  beforeAll(async () => {
    t = await createTestApp();
    // alice owns the workspace, bob is an admin, carol a plain member (given publish_workflows per test)
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    vendors = (await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name' })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  let seq = 0;
  const bind = async (tableId: string, statusKey: string, workflowKey = `wf_${++seq}`, user: 'alice' | 'bob' | 'carol' = 'alice') =>
    as(user)
      .post(`/v1/tables/${tableId}/workflows`)
      .send({ workflowKey, workflowName: workflowKey, statusColumn: { key: statusKey, label: statusKey }, startPolicy: 'manual', restartPolicy: 'never' });
  const draftOf = async (workflowId: string): Promise<string> => (await as('alice').get(`/v1/workflows/${workflowId}`)).body.draftVersionId;
  /** A normal state on the draft, reachable from `start` and leading to `done`. */
  const addState = async (workflowId: string, st: { key: string; name: string; kind: 'normal' }): Promise<void> => {
    const v = await draftOf(workflowId);
    expect((await as('alice').post(`/v1/workflow-versions/${v}/states`).send(st)).status).toBe(201);
    const tr = (key: string, from: string, to: string) => as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key, name: key, fromStateKey: from, toStateKey: to });
    expect((await tr(`to_${st.key}`, 'start', st.key)).status).toBe(201);
    expect((await tr(`from_${st.key}`, st.key, 'done')).status).toBe(201);
  };
  const publishDraft = async (workflowId: string, user: 'alice' | 'bob' | 'carol' = 'alice') => {
    const r = await as(user).post(`/v1/workflow-versions/${await draftOf(workflowId)}/publish`);
    expect(r.status).toBe(200);
    return r.body as { id: string; status: string; version: number; publishedAt: string | null; publishedBy: string | null };
  };
  const tableOf = async (id: string): Promise<TableDTO> => (await as('alice').get(`/v1/tables/${id}`)).body;
  const columnOf = async (tableId: string, key: string): Promise<ColumnDTO> => {
    const c = (await tableOf(tableId)).columns.find((x) => x.key === key);
    if (!c) throw new Error(`no column ${key}`);
    return c;
  };
  const choices = (c: ColumnDTO): string[] => (c.options?.choices ?? []).map((x) => x.value);

  /** A published function (real function routes) whose version id is returned. */
  const publishedFunction = async (key: string): Promise<{ functionId: string; versionId: string }> => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    const s = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] });
    expect(s.status).toBe(200);
    const p = await as('alice').post(`/v1/function-versions/${d.id}/publish`);
    expect(p.status).toBe(200);
    return { functionId: f.id, versionId: d.id };
  };
  const transitionId = async (versionId: string, key: string): Promise<string> => {
    const g = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body;
    return g.transitions.find((x: { key: string }) => x.key === key).id;
  };

  test('binding creates workflow, draft and status column; publish syncs options', async () => {
    const r = await bind(vendors, 'onboarding', 'onboarding');
    expect(r.status).toBe(201);
    const b = r.body;
    expect(b).toMatchObject({ tableId: vendors, startPolicy: 'manual', restartPolicy: 'never', startCondition: null });
    const wf = (await as('alice').get(`/v1/workflows/${b.workflowId}`)).body;
    expect(wf).toMatchObject({ key: 'onboarding', name: 'onboarding', tableId: vendors, statusColumnId: b.statusColumnId, publishedVersionId: null });
    expect(wf.versions).toHaveLength(1);
    expect(wf.versions[0].status).toBe('draft');
    // the column exists at once (no options until the first publish)
    expect(await columnOf(vendors, 'onboarding')).toMatchObject({ type: 'status', statusWorkflowId: b.workflowId });
    await addState(b.workflowId, { key: 'review', name: 'Review', kind: 'normal' });
    const v = await publishDraft(b.workflowId);
    expect(v).toMatchObject({ status: 'published', version: 1 });
    expect(v.publishedAt).not.toBeNull();
    expect(v.publishedBy).not.toBeNull();
    const col = await columnOf(vendors, 'onboarding');
    expect(col.type).toBe('status');
    expect(col.statusWorkflowId).toBe(b.workflowId);
    expect(choices(col)).toEqual(['start', 'review', 'done']);
    expect(col.options?.choices?.map((c) => c.label)).toEqual(['Start', 'Review', 'Done']);
    const detail = (await as('alice').get(`/v1/workflows/${b.workflowId}`)).body;
    expect(detail.publishedVersionId).toBe(v.id);
    // the sync is on the table: the check constraint rejects a value that is no state
    const [{ physical_name: tbl }] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [vendors]);
    const [{ physical_name: phys }] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where id = $1`, [col.id]);
    const schema = dataSchemaOf(ws);
    await expect(adminSql(`insert into ${schema}."${tbl}" ("${phys}") values ('nope')`)).rejects.toMatchObject({ code: '23514' });
  });

  test('two workflows bind to one table on two status columns', async () => {
    const table = (await makeTable(ws, 'alice', 'suppliers', [colReq('text', { key: 'name' })])).id;
    const a = (await bind(table, 'onboarding', 'sup_onboarding')).body;
    const c = (await bind(table, 'compliance', 'sup_compliance')).body;
    expect(a.statusColumnId).not.toBe(c.statusColumnId);
    const dto = await tableOf(table);
    expect(dto.workflows).toHaveLength(2);
    expect(dto.workflows.map((w) => w.workflowId).sort()).toEqual([a.workflowId, c.workflowId].sort());
  });

  test('binding errors: duplicate workflow key, duplicate column key, no manage_tables', async () => {
    const table = (await makeTable(ws, 'alice', 'bind_errs', [colReq('text', { key: 'name' })])).id;
    expect((await bind(table, 'st1', 'bind_errs_wf')).status).toBe(201);
    const dupWf = await bind(table, 'st2', 'bind_errs_wf');
    expect(dupWf.status).toBe(409);
    expect(dupWf.body.code).toBe('duplicate_key');
    const dupCol = await bind(table, 'st1', 'bind_errs_wf2');
    expect(dupCol.status).toBe(409);
    expect(dupCol.body.code).toBe('duplicate_key');
    // the failed bindings left nothing behind
    expect((await as('alice').get(`/v1/workspaces/${ws}/workflows`)).body.map((w: { key: string }) => w.key)).not.toContain('bind_errs_wf2');
    const denied = await bind(table, 'st3', 'bind_errs_wf3', 'carol');
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('missing_permission');
    expect(denied.body.details.permission).toBe('manage_tables');
    expect((await as('bob').get(`/v1/tables/${table}`)).body.workflows).toHaveLength(1);
  });

  test('PATCH /v1/table-workflows/:id updates the policies; needs manage_tables', async () => {
    const table = (await makeTable(ws, 'alice', 'patched', [colReq('text', { key: 'name' })])).id;
    const b = (await bind(table, 'stage', 'patched_wf')).body;
    const p = await as('alice').patch(`/v1/table-workflows/${b.id}`).send({ startPolicy: 'on_condition', startCondition: { '==': [{ var: 'row.name' }, 'x'] }, restartPolicy: 'when_final' });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ id: b.id, startPolicy: 'on_condition', restartPolicy: 'when_final', startCondition: { '==': [{ var: 'row.name' }, 'x'] } });
    expect((await as('carol').patch(`/v1/table-workflows/${b.id}`).send({ startPolicy: 'manual' })).body.code).toBe('missing_permission');
    expect((await as('alice').patch(`/v1/table-workflows/00000000-0000-4000-8000-000000000000`).send({ startPolicy: 'manual' })).status).toBe(404);
  });

  test('publish refuses with every error in invalid_definition.problems', async () => {
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'broken', name: 'Broken' })).body;
    const v = wf.versions[0].id as string;
    const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
    // no final state left; the transition keeps a role that does not exist
    expect((await as('alice').patch(`/v1/states/${g.states.find((s: { key: string }) => s.key === 'done').id}`).send({ kind: 'normal' })).status).toBe(200);
    await adminSql(`update public.transitions set allowed_roles = '{ghost}' where workspace_id = $1 and version_id = $2`, [ws, v]);
    const r = await as('alice').post(`/v1/workflow-versions/${v}/publish`);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
    expect(r.body.details.problems.map((p: { code: string }) => p.code)).toEqual(expect.arrayContaining(['no_final', 'unknown_role']));
    expect(r.body.details.problems.every((p: { level: string }) => p.level === 'error')).toBe(true);
    // nothing changed
    const after = (await as('alice').get(`/v1/workflows/${wf.id}`)).body;
    expect(after.publishedVersionId).toBeNull();
    expect(after.versions[0].status).toBe('draft');
  });

  test('a published version is not a draft (409 workflow_locked); an unknown version is 404; carol may not publish', async () => {
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'once', name: 'Once' })).body;
    const v = wf.versions[0].id as string;
    const denied = await as('carol').post(`/v1/workflow-versions/${v}/publish`);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'publish_workflows' } });
    expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(200);
    const again = await as('alice').post(`/v1/workflow-versions/${v}/publish`);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('workflow_locked');
    expect((await as('alice').post(`/v1/workflow-versions/00000000-0000-4000-8000-000000000000/publish`)).status).toBe(404);
  });

  test('can_publish on workflow_access lets a member publish that workflow only', async () => {
    await grantPermissionRole(ws, 'carol', 'flow_publisher', []);
    const a = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'cp_open', name: 'A' })).body;
    const b = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'cp_closed', name: 'B' })).body;
    const grant = await as('alice').put(`/v1/workflows/${a.id}/access/flow_publisher`).send({ canStart: false, startCondition: null, canViewRuns: false, canDesign: false, canPublish: true });
    expect(grant.status).toBe(200);
    expect((await as('carol').post(`/v1/workflow-versions/${b.versions[0].id}/publish`)).status).toBe(403);
    expect((await as('carol').post(`/v1/workflow-versions/${a.versions[0].id}/publish`)).status).toBe(200);
  });

  test('publish pins functions and forms; runs stay on their version after a new publish', async () => {
    const fn = await publishedFunction('pin_fn');
    const form = await makeFormRaw(ws, {});
    await adminSql(`update public.forms set published_version_id = $2 where workspace_id = $1 and id = $3`, [ws, form.versionId, form.id]);
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'pinning', name: 'Pinning' })).body;
    const v1 = wf.versions[0].id as string;
    const tId = await transitionId(v1, 'finish');
    const checks = [{ key: 'c1', label: 'Check', function: { functionId: fn.functionId, versionId: null, bindings: [] }, message: 'no', severity: 'block' }];
    expect((await as('alice').patch(`/v1/transitions/${tId}`).send({ checks, formId: form.id })).status).toBe(200);
    const pub1 = await as('alice').post(`/v1/workflow-versions/${v1}/publish`);
    expect(pub1.body).toMatchObject({ status: 'published' });
    const g1 = (await as('alice').get(`/v1/workflow-versions/${v1}`)).body;
    expect(g1.transitions[0].checks[0].function.versionId).toBe(fn.versionId);
    expect(g1.transitions[0].formVersionId).toBe(form.versionId);

    // a run started on v1
    const [run] = await adminSql<{ id: string }>(
      `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running') returning id`,
      [ws, wf.id, v1],
    );

    // new version: the function has a newer published version by then
    const d = (await as('alice').post(`/v1/workflows/${wf.id}/draft`)).body as { id: string };
    const draftGraph = (await as('alice').get(`/v1/workflow-versions/${d.id}`)).body;
    expect(draftGraph.transitions[0].checks[0].function.versionId).toBeNull();
    const fd = (await as('alice').post(`/v1/functions/${fn.functionId}/draft`)).body as { id: string };
    expect((await as('alice').put(`/v1/function-versions/${fd.id}`).send({ inputSchema: obj, outputSchema: checkOut, code: '(i) => ({ ok: false })', tests: [{ name: 't', input: {}, expect: { ok: false } }] })).status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${fd.id}/publish`)).status).toBe(200);
    const pub2 = await as('alice').post(`/v1/workflow-versions/${d.id}/publish`);
    expect(pub2.status).toBe(200);
    expect(pub2.body).toMatchObject({ version: 2, status: 'published' });

    const g2 = (await as('alice').get(`/v1/workflow-versions/${d.id}`)).body;
    expect(g2.transitions[0].checks[0].function.versionId).toBe(fd.id);
    expect(g2.transitions[0].formVersionId).toBe(form.versionId);
    const detail = (await as('alice').get(`/v1/workflows/${wf.id}`)).body;
    expect(detail.publishedVersionId).toBe(d.id);
    expect(detail.versions.map((x: { version: number; status: string }) => [x.version, x.status])).toEqual([[2, 'published'], [1, 'archived']]);
    const [r] = await adminSql<{ version_id: string }>(`select version_id from public.workflow_runs where id = $1`, [run.id]);
    expect(r.version_id).toBe(v1);
    // v1 keeps its own pin
    expect((await as('alice').get(`/v1/workflow-versions/${v1}`)).body.transitions[0].checks[0].function.versionId).toBe(fn.versionId);
  });

  test('a function without a published version refuses the publish', async () => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'never_published', name: 'x' })).body as { id: string };
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'unpinnable', name: 'U' })).body;
    const v = wf.versions[0].id as string;
    const checks = [{ key: 'c1', label: 'Check', function: { functionId: f.id, versionId: null, bindings: [] }, message: 'no', severity: 'block' }];
    expect((await as('alice').patch(`/v1/transitions/${await transitionId(v, 'finish')}`).send({ checks })).status).toBe(200);
    const r = await as('alice').post(`/v1/workflow-versions/${v}/publish`);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
    expect((await as('alice').get(`/v1/workflows/${wf.id}`)).body.publishedVersionId).toBeNull();
  });

  test('escalate_after_hours materialises an escalate timer on publish (and once, across versions)', async () => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions, position) values ($1, 'boss', 'boss', '{}', 300) on conflict do nothing`, [ws]);
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'escalating', name: 'E' })).body;
    const v = wf.versions[0].id as string;
    const tId = await transitionId(v, 'finish');
    const acc = await as('alice')
      .put(`/v1/transitions/${tId}/access`)
      .send({ allowedRoles: ['boss'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: 2, escalationRoles: ['boss'] });
    expect(acc.status).toBe(200);
    expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(200);
    const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
    const startId = g.states.find((s: { key: string }) => s.key === 'start').id;
    expect(g.timers).toHaveLength(1);
    expect(g.timers[0]).toMatchObject({ key: 'escalate:finish', afterMinutes: 120, action: 'escalate', transitionKey: 'finish', roles: ['boss'], stateId: startId, businessHours: false });
    // a second version copies the graph (with the timer) and publishes again: still one timer
    const d = (await as('alice').post(`/v1/workflows/${wf.id}/draft`)).body as { id: string };
    expect((await as('alice').post(`/v1/workflow-versions/${d.id}/publish`)).status).toBe(200);
    const g2 = (await as('alice').get(`/v1/workflow-versions/${d.id}`)).body;
    expect(g2.timers.map((x: { key: string; afterMinutes: number }) => [x.key, x.afterMinutes])).toEqual([['escalate:finish', 120]]);
  });

  test('read_as: workflow requires manage on read tables and is audited', async () => {
    await grantPermissionRole(ws, 'carol', 'publisher', ['publish_workflows']);
    const fn = await publishedFunction('reader_fn');
    const table = (await makeTable(ws, 'alice', 'secrets', [colReq('text', { key: 'name' })])).id;
    const draftReadAs = async (key: string) => {
      const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key })).body;
      const v = wf.versions[0].id as string;
      const checks = [{ key: 'c1', label: 'Check', function: { functionId: fn.functionId, versionId: null, bindings: [{ name: 'all', kind: 'query', table: 'secrets' }] }, message: 'no', severity: 'block' }];
      const p = await as('alice').patch(`/v1/transitions/${await transitionId(v, 'finish')}`).send({ readAs: 'workflow', checks });
      expect(p.status).toBe(200);
      return { wf, v };
    };
    const forBob = await draftReadAs('read_as_bob');
    const bobPub = await as('bob').post(`/v1/workflow-versions/${forBob.v}/publish`); // bob is admin
    expect(bobPub.body).toMatchObject({ status: 'published' });
    const audit = await adminSql<{ n: number }>(`select count(*)::int n from audit_log where workspace_id = $1 and action = 'workflow.read_as'`, [ws]);
    expect(audit[0].n).toBe(1);
    const [entry] = await adminSql<{ target_id: string; data: { transitionKey: string; tableIds: string[] } }>(
      `select target_id, data from audit_log where workspace_id = $1 and action = 'workflow.read_as'`,
      [ws],
    );
    expect(entry.target_id).toBe(forBob.v);
    expect(entry.data).toMatchObject({ transitionKey: 'finish', tableIds: [table] });

    // carol holds publish_workflows but has no manage on the table
    const forCarol = await draftReadAs('read_as_carol');
    const denied = await as('carol').post(`/v1/workflow-versions/${forCarol.v}/publish`);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage', tableId: table } });
    expect((await adminSql<{ n: number }>(`select count(*)::int n from audit_log where workspace_id = $1 and action = 'workflow.read_as'`, [ws]))[0].n).toBe(1);
    expect((await as('alice').get(`/v1/workflows/${forCarol.wf.id}`)).body.publishedVersionId).toBeNull();
  });

  test('start checks that read tables as the workflow need manage on those tables (binding create/update, version publish) and are audited', async () => {
    await grantPermissionRole(ws, 'carol', 'designer', ['manage_modules', 'manage_tables', 'design_workflows', 'publish_workflows']);
    const fn = await publishedFunction('start_reader_fn');
    const secret = (await makeTable(ws, 'alice', 'start_secrets', [colReq('text', { key: 'name' })])).id;
    const mine = (await makeTable(ws, 'carol', 'carol_own', [colReq('text', { key: 'name' })])).id;
    const startChecks = (bindings: unknown[]) => [{ key: 's1', label: 'Start', function: { functionId: fn.functionId, versionId: null, bindings }, message: 'no', severity: 'block' }];
    const reads = [{ name: 'all', kind: 'query', table: 'start_secrets' }];
    const payload = (key: string, checks: unknown[]) => ({ workflowKey: key, workflowName: key, statusColumn: { key: `${key}_st`, label: key }, startPolicy: 'manual', restartPolicy: 'never', startChecks: checks });
    const auditRows = () => adminSql<{ target_type: string; target_id: string; data: { transitionKey: string; tableIds: string[] } }>(`select target_type, target_id, data from audit_log where workspace_id = $1 and action = 'workflow.read_as' and data->>'transitionKey' = '$start'`, [ws]);

    // carol manages her own table but not start_secrets: a start check reading it is refused on create and on update
    const denied = await as('carol').post(`/v1/tables/${mine}/workflows`).send(payload('start_denied', startChecks(reads)));
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage', tableId: secret } });
    expect(await auditRows()).toHaveLength(0);
    const plain = await as('carol').post(`/v1/tables/${mine}/workflows`).send(payload('start_plain', startChecks([])));
    expect(plain.status).toBe(201);
    const upd = await as('carol').patch(`/v1/table-workflows/${plain.body.id}`).send({ startChecks: startChecks(reads) });
    expect(upd.status).toBe(403);
    expect(upd.body).toMatchObject({ code: 'missing_permission', details: { tableId: secret } });
    // alice manages start_secrets: allowed on create and update, audited against the binding with the $start key
    const made = await as('alice').post(`/v1/tables/${mine}/workflows`).send(payload('start_ok', startChecks(reads)));
    expect(made.status).toBe(201);
    const patched = await as('alice').patch(`/v1/table-workflows/${made.body.id}`).send({ startChecks: startChecks(reads) });
    expect(patched.status).toBe(200);
    const rows = await auditRows();
    expect(rows.filter((r) => r.target_id === made.body.id)).toHaveLength(2);
    expect(rows[0]).toMatchObject({ target_type: 'table_workflow', data: { transitionKey: '$start', tableIds: [secret] } });

    // a standalone workflow version with the same start check: carol cannot publish, alice can (audited on the version)
    const draftWith = async (key: string) => {
      const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key })).body;
      const v = wf.versions[0].id as string;
      await adminSql(`update public.workflow_versions set start_checks = $3::jsonb where workspace_id = $1 and id = $2`, [ws, v, JSON.stringify(startChecks(reads))]);
      return v;
    };
    const vCarol = await draftWith('start_ver_carol');
    const refused = await as('carol').post(`/v1/workflow-versions/${vCarol}/publish`);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage', tableId: secret } });
    const vAlice = await draftWith('start_ver_alice');
    expect((await as('alice').post(`/v1/workflow-versions/${vAlice}/publish`)).status).toBe(200);
    expect((await auditRows()).some((r) => r.target_type === 'workflow_version' && r.target_id === vAlice && r.data.tableIds[0] === secret)).toBe(true);
  });

  test('removing a state that rows hold blocks publish (status_state_in_use)', async () => {
    const table = (await makeTable(ws, 'alice', 'held', [colReq('text', { key: 'name' })])).id;
    const b = (await bind(table, 'stage', 'held_wf')).body;
    await addState(b.workflowId, { key: 'review', name: 'Review', kind: 'normal' });
    await publishDraft(b.workflowId);
    const col = await columnOf(table, 'stage');
    const [{ physical_name: tbl }] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [table]);
    const [{ physical_name: phys }] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where id = $1`, [col.id]);
    const schema = dataSchemaOf(ws);
    await adminSql(`insert into ${schema}."${tbl}" ("${phys}") values ('review'), ('review')`);

    const d = (await as('alice').post(`/v1/workflows/${b.workflowId}/draft`)).body as { id: string };
    const g = (await as('alice').get(`/v1/workflow-versions/${d.id}`)).body;
    for (const tr of g.transitions.filter((x: { key: string }) => x.key.endsWith('review'))) expect((await as('alice').delete(`/v1/transitions/${tr.id}`)).status).toBe(204);
    expect((await as('alice').delete(`/v1/states/${g.states.find((s: { key: string }) => s.key === 'review').id}`)).status).toBe(204);
    const r = await as('alice').post(`/v1/workflow-versions/${d.id}/publish`);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
    expect(r.body.details.problems).toContainEqual(expect.objectContaining({ level: 'error', code: 'status_state_in_use', path: 'states.review' }));
    // the column still lists the old states
    expect(choices(await columnOf(table, 'stage'))).toEqual(['start', 'review', 'done']);
  });

  test('a lost status sync is repaired by PATCH /v1/table-workflows/:id (status_options_drift, idempotent)', async () => {
    const table = (await makeTable(ws, 'alice', 'drifting', [colReq('text', { key: 'name' })])).id;
    const b = (await bind(table, 'stage', 'drifting_wf')).body;
    const v = await publishDraft(b.workflowId);
    expect(choices(await columnOf(table, 'stage'))).toEqual(['start', 'done']);
    // the sync after commit did not happen: options edited behind the engine's back
    await adminSql(`update public.data_columns set options = '{"choices":[{"value":"start","label":"Start"}]}'::jsonb where workspace_id = $1 and id = $2`, [ws, b.statusColumnId]);
    const report = (await as('alice').post(`/v1/workflow-versions/${v.id}/validate`)).body;
    expect(report.problems).toContainEqual(expect.objectContaining({ level: 'warning', code: 'status_options_drift' }));
    const fix = await as('alice').patch(`/v1/table-workflows/${b.id}`).send({});
    expect(fix.status).toBe(200);
    expect(choices(await columnOf(table, 'stage'))).toEqual(['start', 'done']);
    expect((await as('alice').post(`/v1/workflow-versions/${v.id}/validate`)).body.problems.map((p: { code: string }) => p.code)).not.toContain('status_options_drift');
    // running the sync again changes nothing
    expect((await as('alice').patch(`/v1/table-workflows/${b.id}`).send({})).status).toBe(200);
    expect(choices(await columnOf(table, 'stage'))).toEqual(['start', 'done']);
  });

  test('publish pins version startChecks, the start form and an emitter transform', async () => {
    const fn = await publishedFunction('pin_more_fn');
    const form = await makeFormRaw(ws, {});
    await adminSql(`update public.forms set published_version_id = $2 where workspace_id = $1 and id = $3`, [ws, form.versionId, form.id]);
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'pin_more', name: 'Pin more' })).body;
    const v = wf.versions[0].id as string;
    const startChecks = [{ key: 's1', label: 'Start', function: { functionId: fn.functionId, versionId: null, bindings: [] }, message: 'no', severity: 'block' }];
    await adminSql(`update public.workflow_versions set start_checks = $3::jsonb, start_form_id = $4 where workspace_id = $1 and id = $2`, [ws, v, JSON.stringify(startChecks), form.id]);
    const em = await as('alice')
      .post(`/v1/workflow-versions/${v}/emitters`)
      .send({
        emitOn: 'state_enter', target: 'notify', config: { to: { kind: 'admins' }, title: 'Hi' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null,
        transform: { functionId: fn.functionId, versionId: null, bindings: [] }, enabled: true, stateKey: 'done', position: 0,
      });
    expect(em.status).toBe(201);
    const pub = await as('alice').post(`/v1/workflow-versions/${v}/publish`);
    expect(pub.status).toBe(200);
    expect(pub.body.startFormVersionId).toBe(form.versionId);
    const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
    expect(g.version.startChecks[0].function.versionId).toBe(fn.versionId);
    expect(g.version.startFormVersionId).toBe(form.versionId);
    expect(g.emitters[0].transform.versionId).toBe(fn.versionId);
  });

  test('a from-anywhere escalation gets one timer per initial and normal state', async () => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions, position) values ($1, 'boss', 'boss', '{}', 300) on conflict do nothing`, [ws]);
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'anywhere', name: 'Anywhere' })).body;
    await addState(wf.id, { key: 'review', name: 'Review', kind: 'normal' });
    const v = await draftOf(wf.id);
    const tr = await as('alice').post(`/v1/workflow-versions/${v}/transitions`).send({ key: 'bump', name: 'Bump', fromStateKey: 'start', toStateKey: 'done' });
    expect(tr.status).toBe(201);
    await adminSql(`update public.transitions set from_state_id = null where workspace_id = $1 and id = $2`, [ws, tr.body.id]); // from anywhere
    const acc = await as('alice')
      .put(`/v1/transitions/${tr.body.id}/access`)
      .send({ allowedRoles: ['boss'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: 1, escalationRoles: ['boss'] });
    expect(acc.status).toBe(200);
    expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(200);
    const g = (await as('alice').get(`/v1/workflow-versions/${v}`)).body;
    const idOf = (k: string): string => g.states.find((s: { key: string }) => s.key === k).id;
    const timers = g.timers.filter((x: { key: string }) => x.key === 'escalate:bump');
    expect(timers.map((x: { stateId: string }) => x.stateId).sort()).toEqual([idOf('start'), idOf('review')].sort());
    expect(timers.every((x: { afterMinutes: number }) => x.afterMinutes === 60)).toBe(true);
  });

  test('concurrent publishes of one draft: one 200, one 409 workflow_locked, a single published version', async () => {
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'racing', name: 'Racing' })).body;
    const v = wf.versions[0].id as string;
    const rs = await Promise.all([as('alice').post(`/v1/workflow-versions/${v}/publish`), as('bob').post(`/v1/workflow-versions/${v}/publish`)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)?.body.code).toBe('workflow_locked');
    const detail = (await as('alice').get(`/v1/workflows/${wf.id}`)).body;
    expect(detail.versions.filter((x: { status: string }) => x.status === 'published')).toHaveLength(1);
    expect(detail.publishedVersionId).toBe(v);
  });

  test('a late status sync writes the current published options, not stale ones', async () => {
    const table = (await makeTable(ws, 'alice', 'late_sync', [colReq('text', { key: 'name' })])).id;
    const b = (await bind(table, 'stage', 'late_sync_wf')).body;
    await publishDraft(b.workflowId); // v1: start, done
    await as('alice').post(`/v1/workflows/${b.workflowId}/draft`);
    await addState(b.workflowId, { key: 'review', name: 'Review', kind: 'normal' });
    await publishDraft(b.workflowId); // v2: start, done, review
    expect(choices(await columnOf(table, 'stage')).sort()).toEqual(['done', 'review', 'start']);
    // v1's sync arrives last: the column is put back to v1's options behind the engine's back, then the sync runs
    await adminSql(`update public.data_columns set options = '{"choices":[{"value":"start","label":"Start"},{"value":"done","label":"Done"}]}'::jsonb where workspace_id = $1 and id = $2`, [ws, b.statusColumnId]);
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: `test-${randomUUID()}` };
    await t.app.get(BindingsService).syncOptions(ctx, table, b.statusColumnId, b.workflowId);
    expect(choices(await columnOf(table, 'stage')).sort()).toEqual(['done', 'review', 'start']);
  });

  test('a failed status sync is retried, audited, reported as drift and repaired by PATCH; publish still succeeds', async () => {
    const table = (await makeTable(ws, 'alice', 'sync_fails', [colReq('text', { key: 'name' })])).id;
    const b = (await bind(table, 'stage', 'sync_fails_wf')).body;
    const spy = jest.spyOn(t.app.get(BindingsService), 'syncOptions').mockRejectedValue(new Error('ddl went away'));
    let v: { id: string; status: string };
    try {
      v = await publishDraft(b.workflowId);
    } finally {
      expect(spy).toHaveBeenCalledTimes(2); // once, retried once
      spy.mockRestore();
    }
    expect(v.status).toBe('published');
    const [audit] = await adminSql<{ target_id: string; data: { workflowId: string; error: string } }>(
      `select target_id, data from audit_log where workspace_id = $1 and action = 'workflow.status_sync_failed'`,
      [ws],
    );
    expect(audit.target_id).toBe(v.id);
    expect(audit.data).toMatchObject({ workflowId: b.workflowId, error: 'ddl went away' });
    expect(choices(await columnOf(table, 'stage'))).toEqual([]);
    // drift shows on the published version and on the next draft
    expect((await as('alice').post(`/v1/workflow-versions/${v.id}/validate`)).body.problems).toContainEqual(expect.objectContaining({ level: 'warning', code: 'status_options_drift' }));
    const d = (await as('alice').post(`/v1/workflows/${b.workflowId}/draft`)).body as { id: string };
    expect((await as('alice').post(`/v1/workflow-versions/${d.id}/validate`)).body.problems).toContainEqual(expect.objectContaining({ level: 'warning', code: 'status_options_drift' }));
    expect((await as('alice').patch(`/v1/table-workflows/${b.id}`).send({})).status).toBe(200);
    expect(choices(await columnOf(table, 'stage'))).toEqual(['start', 'done']);
    expect((await as('alice').post(`/v1/workflow-versions/${d.id}/validate`)).body.problems.map((p: { code: string }) => p.code)).not.toContain('status_options_drift');
  });

  test('binding startEffects and startChecks are validated and stored; function refs of start checks are pinned at save', async () => {
    const table = (await makeTable(ws, 'alice', 'effects', [colReq('text', { key: 'name' })])).id;
    const other = (await makeTable(ws, 'alice', 'effect_targets', [colReq('text', { key: 'note' })])).id;
    const ok = { key: 'e1', kind: 'create_row', table: other, values: { note: '{{row.name}}' } };
    const payload = (workflowKey: string, extra: Record<string, unknown>) => ({ workflowKey, workflowName: 'E', statusColumn: { key: 'st', label: 'St' }, startPolicy: 'manual', restartPolicy: 'never', ...extra });
    // a start effect that names no table: invalid_definition {problems}, nothing created
    const bad = await as('alice').post(`/v1/tables/${table}/workflows`).send(payload('effects_bad', { startEffects: [{ ...ok, table: randomUUID() }] }));
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_definition');
    expect(bad.body.details.problems.map((x: { code: string }) => x.code)).toContain('effect_target');
    expect((await adminSql(`select 1 from public.workflows where workspace_id = $1 and key = 'effects_bad'`, [ws])).length).toBe(0);
    // check_shape, unknown_logic_op and start_check_calls at save
    const shape = await as('alice').post(`/v1/tables/${table}/workflows`).send(payload('checks_bad', { startChecks: [{ key: 'c', label: 'c', message: 'no', severity: 'block' }] }));
    expect(shape.status).toBeGreaterThanOrEqual(400); // the request schema already refuses a check with neither rule nor function
    expect(shape.status).toBeLessThan(500);
    const op = await as('alice').post(`/v1/tables/${table}/workflows`).send(payload('checks_op', { startChecks: [{ key: 'c', label: 'c', rule: { nope: [1] }, message: 'no', severity: 'block' }] }));
    expect(op.body.details.problems.map((x: { code: string }) => x.code)).toContain('unknown_logic_op');
    const calls = await as('alice').post(`/v1/tables/${table}/workflows`).send(payload('checks_calls', { startChecks: [{ key: 'c', label: 'c', rule: { '==': [{ var: 'calls.x' }, 1] }, message: 'no', severity: 'block' }] }));
    expect(calls.body.details.problems.map((x: { code: string }) => x.code)).toContain('start_check_calls');
    // valid: stored, returned
    const fn = await publishedFunction('bind_start_fn');
    const fnCheck = { key: 'f', label: 'f', function: { functionId: fn.functionId, versionId: null, bindings: [] }, message: 'no', severity: 'block' };
    const made = await as('alice').post(`/v1/tables/${table}/workflows`).send(payload('effects_ok', { startEffects: [ok], startChecks: [fnCheck] }));
    expect(made.status).toBe(201);
    expect(made.body.startEffects).toEqual([ok]);
    expect(made.body.startChecks[0].function.versionId).toBe(fn.versionId); // pinned at save
    // PATCH: replace, validate and pin
    const p = await as('alice').patch(`/v1/table-workflows/${made.body.id}`).send({ startEffects: [{ ...ok, values: { note: 1 } }] });
    expect(p.status).toBe(422);
    expect(p.body.details.problems.map((x: { code: string }) => x.code)).toContain('effect_mapping_type');
    const patched = await as('alice').patch(`/v1/table-workflows/${made.body.id}`).send({ startEffects: [], startChecks: [fnCheck] });
    expect(patched.status).toBe(200);
    expect(patched.body.startEffects).toEqual([]);
    expect(patched.body.startChecks[0].function.versionId).toBe(fn.versionId);
    expect((await as('alice').get(`/v1/workflows/${made.body.workflowId}`)).body.id).toBe(made.body.workflowId);
  });

});

describe('[workflows] bound runs', () => {
  let t: TestApp;
  let ws: string;
  let vendors: string;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    vendors = (await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name' })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A published bound workflow (start -> done) on `tableId` with its own status column. */
  const boundWorkflow = async (tableId: string, statusKey: string, restartPolicy: 'never' | 'when_final' = 'never') => {
    const key = `bw_${++seq}`;
    const b = (
      await as('alice').post(`/v1/tables/${tableId}/workflows`).send({ workflowKey: key, workflowName: key, statusColumn: { key: statusKey, label: statusKey }, startPolicy: 'manual', restartPolicy })
    ).body as { workflowId: string; statusColumnId: string };
    const w = (await as('alice').get(`/v1/workflows/${b.workflowId}`)).body as { draftVersionId: string };
    expect((await as('alice').post(`/v1/workflow-versions/${w.draftVersionId}/publish`)).status).toBe(200);
    return { workflowId: b.workflowId, statusColumnId: b.statusColumnId, statusKey };
  };
  const newRow = async (tableId: string, name = 'V'): Promise<string> => (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name } })).body.id;
  const startBound = (tableId: string, rowId: string, statusColumnId: string, user: 'alice' | 'bob' | 'carol' = 'alice') =>
    as(user).post(`/v1/tables/${tableId}/rows/${rowId}/runs/${statusColumnId}`).send({ input: {} });
  const statusOf = async (tableId: string, rowId: string, key: string): Promise<unknown> => (await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`)).body.row.values[key];

  test('start on a row writes the initial state into the status column', async () => {
    const { statusColumnId, statusKey, workflowId } = await boundWorkflow(vendors, 'onboarding');
    const row = await newRow(vendors);
    const r = await startBound(vendors, row, statusColumnId);
    expect(r.status).toBe(201);
    expect(await statusOf(vendors, row, statusKey)).toBe('start');
    expect(r.body).toMatchObject({ tableId: vendors, rowId: row, statusColumnId, workflowId, status: 'running', state: { key: 'start' }, runNo: 1 });
    // the row history names the run, and the run history has its start entry
    const h = await adminSql<{ run_id: string | null }>(`select run_id from public.row_history where row_id = $1 and run_id is not null`, [row]);
    expect(h.map((x) => x.run_id)).toContain(r.body.id);
    expect((await as('alice').get(`/v1/runs/${r.body.id}`)).body.history[0]).toMatchObject({ kind: 'start' });
  });

  test('second start on the same row and status column → 409 run_exists; other status column allowed', async () => {
    const a = await boundWorkflow(vendors, 'st_a');
    const b = await boundWorkflow(vendors, 'st_b');
    const row = await newRow(vendors);
    expect((await startBound(vendors, row, a.statusColumnId)).status).toBe(201);
    const dup = await startBound(vendors, row, a.statusColumnId);
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('run_exists');
    expect((await startBound(vendors, row, b.statusColumnId)).status).toBe(201);
    // two concurrent starts on a fresh row: one wins, the other is run_exists (partial unique index backstop)
    const row2 = await newRow(vendors);
    const both = await Promise.all([startBound(vendors, row2, a.statusColumnId), startBound(vendors, row2, a.statusColumnId)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(both.find((x) => x.status === 409)?.body.code).toBe('run_exists');
  });

  test('restart_policy when_final allows a new run after completion; never refuses', async () => {
    const never = await boundWorkflow(vendors, 'rp_never', 'never');
    const whenFinal = await boundWorkflow(vendors, 'rp_final', 'when_final');
    const row = await newRow(vendors);
    const n1 = (await startBound(vendors, row, never.statusColumnId)).body;
    const f1 = (await startBound(vendors, row, whenFinal.statusColumnId)).body;
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where id = any($1::uuid[])`, [[n1.id, f1.id]]);
    const again = await startBound(vendors, row, never.statusColumnId);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('run_exists');
    const restarted = await startBound(vendors, row, whenFinal.statusColumnId);
    expect(restarted.status).toBe(201);
    expect(restarted.body.runNo).toBe(2);
    // when_final still refuses while the new run is running
    expect((await startBound(vendors, row, whenFinal.statusColumnId)).body.code).toBe('run_exists');
  });

  test('an invoker in create_row_and_start mode writes the row as the workflow (origin workflow) and starts the bound run, once', async () => {
    const { workflowId, statusKey, statusColumnId } = await boundWorkflow(vendors, 'via_invoker');
    const inv = async (tableId: string | null): Promise<string> =>
      (
        await adminSql<{ id: string }>(
          `insert into public.invokers (workspace_id, workflow_id, kind, mode, config, input_mapping, table_id) values ($1, $2, 'event', 'create_row_and_start', '{}'::jsonb, $3::jsonb, $4) returning id`,
          [ws, workflowId, JSON.stringify({ name: '$.payload.vendor_name' }), tableId],
        )
      )[0].id;
    const queueInvoke = (invokerId: string, key: string, payload: Record<string, unknown>) =>
      t.app.get(DbService).withWorker(ws, `t8-${randomUUID()}`, (tx) =>
        t.app.get(EngineJobsService).queue(tx, { workspaceId: ws, kind: 'invoke', idempotencyKey: key, payload: { invokerId, payload }, rootRunId: null, depth: 1 }),
      );
    const ok = await inv(vendors);
    await queueInvoke(ok, 'ci-1', { vendor_name: 'Made by invoker' });
    await drainQueue('wb_jobs');
    await drainQueue('wb_jobs');
    const [job] = await adminSql<{ status: string; result: { runId: string; rowId: string } }>(`select status, result from public.jobs where workspace_id = $1 and idempotency_key = 'ci-1'`, [ws]);
    expect(job.status).toBe('done');
    const run = (await adminSql<{ table_id: string; row_id: string; status_column_id: string; started_by: string | null; depth: number }>(`select table_id, row_id, status_column_id, started_by, depth from workflow_runs where id = $1`, [job.result.runId]))[0];
    expect(run).toMatchObject({ table_id: vendors, row_id: job.result.rowId, status_column_id: statusColumnId, started_by: null });
    expect(await statusOf(vendors, run.row_id, statusKey)).toBe('start');
    expect((await as('alice').get(`/v1/tables/${vendors}/rows/${run.row_id}`)).body.row.values.name).toBe('Made by invoker');
    // the row was created with origin 'workflow' (the workflow's service identity); its creation history is linked to the run
    // afterwards in the start's own transaction (Rev 8 S3), and the status write named the run itself
    const hist = await adminSql<{ origin: string; run_id: string | null; changes: Record<string, unknown> }>(`select origin, run_id, changes from public.row_history where row_id = $1 order by created_at, id`, [run.row_id]);
    expect(hist[0]).toMatchObject({ origin: 'workflow', run_id: job.result.runId });
    expect(hist.every((h) => h.run_id === job.result.runId)).toBe(true);
    expect(hist.map((h) => h.origin)).toEqual(hist.map(() => 'workflow'));
    // a table that is not the workflow's bound table: the job dies before writing anything
    const bad = await inv((await makeTable(ws, 'alice', 'not_bound_here', [colReq('text', { key: 'name' })])).id);
    await queueInvoke(bad, 'ci-2', { vendor_name: 'nope' });
    await drainQueue('wb_jobs');
    const [dead] = await adminSql<{ status: string; last_error: string }>(`select status, last_error from public.jobs where workspace_id = $1 and idempotency_key = 'ci-2'`, [ws]);
    expect(dead.status).toBe('dead');
    expect(dead.last_error).toMatch(/not bound to the invoker's table/);
    expect((await adminSql(`select 1 from public.workflow_runs where workflow_id = $1`, [workflowId])).length).toBe(1);
  });

  test('create row and start in one call (t:create)', async () => {
    const { workflowId, statusKey } = await boundWorkflow(vendors, 'created');
    const r = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, createRow: { name: 'Made by start' } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ tableId: vendors, status: 'running', state: { key: 'start' } });
    expect(await statusOf(vendors, r.body.rowId, statusKey)).toBe('start');
    expect((await as('alice').get(`/v1/tables/${vendors}/rows/${r.body.rowId}`)).body.row.values.name).toBe('Made by start');
    // carol has no create right on vendors' rows beyond the member default? she may not start anyway (no can_start)
    expect((await as('carol').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, createRow: { name: 'x' } })).body.code).toBe('cannot_start');
  });

  test('the engine sees every column: a start condition over a hidden column and a row.<hiddenCol> correlation path', async () => {
    const table = (await makeTable(ws, 'alice', 'hidden_cols', [colReq('text', { key: 'name' }), colReq('text', { key: 'secret' })])).id;
    await setColumnLevel(ws, table, 'secret', 'member', 'hidden');
    const { workflowId, statusColumnId } = await boundWorkflow(table, 'hc_status');
    expect((await as('alice').patch(`/v1/workflows/${workflowId}`).send({ correlationPath: 'row.secret' })).status).toBe(200);
    await addRole(ws, 'hc_starter', []);
    await setRoleKeys(ws, 'carol', ['hc_starter']);
    const cond = { '==': [{ var: 'row.secret' }, 'open'] };
    expect((await as('alice').put(`/v1/workflows/${workflowId}/access/hc_starter`).send({ canStart: true, startCondition: cond, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const mk = async (secret: string) => (await as('alice').post(`/v1/tables/${table}/rows`).send({ values: { name: 'n', secret } })).body.id as string;
    // carol cannot see the column ...
    const open = await mk('open');
    expect((await as('carol').get(`/v1/tables/${table}/rows/${open}`)).body.row.values).not.toHaveProperty('secret');
    // ... yet the condition over it sees the real value
    const ok = await startBound(table, open, statusColumnId, 'carol');
    expect(ok.status).toBe(201);
    expect((await adminSql<{ correlation_key: string }>(`select correlation_key from public.workflow_runs where id = $1`, [ok.body.id]))[0].correlation_key).toBe('open');
    const closed = await mk('closed');
    const no = await startBound(table, closed, statusColumnId, 'carol');
    expect(no.status).toBe(403);
    expect(no.body.code).toBe('cannot_start');
    // correlation_path row.<col> for the owner, and after createRow
    const viaCreate = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, createRow: { name: 'c', secret: 'made' } });
    expect(viaCreate.status).toBe(201);
    expect((await adminSql<{ correlation_key: string }>(`select correlation_key from public.workflow_runs where id = $1`, [viaCreate.body.id]))[0].correlation_key).toBe('made');
  });

  test('can_start alone is not enough: createRow needs t:create and a rowRef needs t:edit', async () => {
    const ro = (await makeTable(ws, 'alice', 'ro_vendors', [colReq('text', { key: 'name' })], { memberActions: null })).id; // members only view
    const { workflowId, statusColumnId } = await boundWorkflow(ro, 'rights');
    await addRole(ws, 'starter', []);
    await setRoleKeys(ws, 'carol', ['starter']);
    expect((await as('alice').put(`/v1/workflows/${workflowId}/access/starter`).send({ canStart: true, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false })).status).toBe(200);
    const row = await newRow(ro);
    const noEdit = await startBound(ro, row, statusColumnId, 'carol');
    expect(noEdit.status).toBe(403);
    expect(noEdit.body.code).toBe('forbidden');
    const noCreate = await as('carol').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, createRow: { name: 'nope' } });
    expect(noCreate.status).toBe(403);
    expect(await adminSql(`select 1 from public.workflow_runs where workflow_id = $1`, [workflowId])).toHaveLength(0);
  });

  test('Idempotency-Key on the bound start: a repeat replays the RunDTO instead of 409 run_exists', async () => {
    const { statusColumnId } = await boundWorkflow(vendors, 'idem_bound');
    const row = await newRow(vendors);
    const send = (key: string) => as('alice').post(`/v1/tables/${vendors}/rows/${row}/runs/${statusColumnId}`).set('Idempotency-Key', key).send({ input: {} });
    const a = await send('B-K1-bound');
    const b = await send('B-K1-bound');
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body).toEqual(a.body);
    expect(await adminSql(`select 1 from workflow_runs where row_id = $1 and status_column_id = $2`, [row, statusColumnId])).toHaveLength(1);
    // without the key the same repeat is refused
    expect((await startBound(vendors, row, statusColumnId)).body.code).toBe('run_exists');
  });

  test('a bound workflow needs rowRef or createRow; rowRef must be a row of the bound table; the status column must match', async () => {
    const { workflowId, statusColumnId } = await boundWorkflow(vendors, 'needs_row');
    expect((await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {} })).status).toBe(422);
    const other = (await makeTable(ws, 'alice', 'others', [colReq('text', { key: 'name' })])).id;
    const foreign = await newRow(other);
    expect((await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, rowRef: { tableId: other, rowId: foreign } })).status).toBe(422);
    const row = await newRow(vendors);
    expect((await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, rowRef: { tableId: vendors, rowId: row } })).status).toBe(201);
    // a status column that is not bound to any workflow of the table
    const plain = (await as('alice').get(`/v1/tables/${vendors}`)).body.columns.find((c: { key: string }) => c.key === 'name').id;
    expect((await startBound(vendors, await newRow(vendors), plain)).status).toBe(404);
    expect((await startBound(vendors, randomUUID(), statusColumnId)).status).toBe(404);
  });

  test('cancel keeps the status column value; a never-restart workflow still refuses a second run', async () => {
    const { statusColumnId, statusKey } = await boundWorkflow(vendors, 'cancelable');
    const row = await newRow(vendors);
    const run = (await startBound(vendors, row, statusColumnId)).body;
    const c = await as('alice').post(`/v1/runs/${run.id}/cancel`).send({ reason: 'oops' });
    expect(c.body).toMatchObject({ status: 'cancelled', rowId: row, state: { key: 'start' } });
    expect(await statusOf(vendors, row, statusKey)).toBe('start');
    // restart_policy 'never' with a previous (cancelled) run still refuses
    expect((await startBound(vendors, row, statusColumnId)).body.code).toBe('run_exists');
  });

  describe('run access on real grants', () => {
    let fx: BindingFixture;
    let wfId: string;
    let statusColumnId: string;
    let southRun: string;
    let northRun: string;

    beforeAll(async () => {
      fx = await makeBindingFixture();
      wfId = (await adminSql<{ id: string }>(`select id from public.workflows where workspace_id = $1 and key = $2`, [fx.ws, fx.workflowKey]))[0].id;
      statusColumnId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'status'`, [fx.purchaseRequests.id]))[0].id;
      southRun = (await as('alice').post(`/v1/tables/${fx.purchaseRequests.id}/rows/${fx.prIds.south1}/runs/${statusColumnId}`).send({ input: {} })).body.id;
      northRun = (await as('alice').post(`/v1/tables/${fx.purchaseRequests.id}/rows/${fx.prIds.north1}/runs/${statusColumnId}`).send({ input: {} })).body.id;
    });

    test('a bound run is readable by whoever can view the row, 404 otherwise', async () => {
      expect(wfId).toBeTruthy();
      expect((await as('carol').get(`/v1/runs/${southRun}`)).status).toBe(200); // viewer: every row
      expect((await as('carol').get(`/v1/runs/${northRun}`)).status).toBe(200);
      expect((await as('erin').get(`/v1/runs/${southRun}`)).status).toBe(200); // region-scoped to south
      const hidden = await as('erin').get(`/v1/runs/${northRun}`);
      expect(hidden.status).toBe(404);
      expect(hidden.body.code).toBe('not_found');
      expect((await as('frank').get(`/v1/runs/${southRun}`)).status).toBe(404); // no access to the table
      expect((await as('erin').post(`/v1/runs/${northRun}/cancel`).send({})).status).toBe(404);
    });

    test('GET /runs lists only readable bound runs', async () => {
      const list = async (u: 'alice' | 'carol' | 'erin' | 'frank') =>
        ((await as(u).get(`/v1/workspaces/${fx.ws}/runs`).query({ workflow: wfId })).body.items as { id: string }[]).map((r) => r.id).sort();
      expect(await list('alice')).toEqual([southRun, northRun].sort());
      expect(await list('carol')).toEqual([southRun, northRun].sort());
      expect(await list('erin')).toEqual([southRun]);
      expect(await list('frank')).toEqual([]);
    });

    test('starting needs edit on the row (and can_start): a viewer gets 403', async () => {
      const denied = await as('carol').post(`/v1/tables/${fx.purchaseRequests.id}/rows/${fx.prIds.south2}/runs/${statusColumnId}`).send({ input: {} });
      expect(denied.status).toBe(403);
      // frank cannot even see the row
      expect((await as('frank').post(`/v1/tables/${fx.purchaseRequests.id}/rows/${fx.prIds.south2}/runs/${statusColumnId}`).send({ input: {} })).status).toBe(404);
    });

    test('the starter reads and cancels a bound run they can view', async () => {
      const r = await as('alice').post(`/v1/runs/${southRun}/cancel`).send({});
      expect(r.status).toBe(200);
    });
  });
});

describe('[workflows] RUN_SUMMARY', () => {
  let t: TestApp;
  let fx: BindingFixture;
  let wfId: string;
  let statusColumnId: string;
  let summary: RunSummaryPort;
  const ctxOf = (user: 'alice' | 'carol' | 'erin' | 'frank'): TenantContext => ({
    workspaceId: fx.ws,
    actor: { kind: 'user', userId: SEED.users[user], roles: user === 'alice' ? ['owner'] : user === 'carol' ? ['viewer'] : user === 'erin' ? ['regional'] : ['member'], attributes: user === 'erin' ? { region: 'south' } : {} },
    requestId: `test-${randomUUID()}`,
  });
  const startOn = async (row: string): Promise<{ id: string }> => {
    const r = await as('alice').post(`/v1/tables/${fx.purchaseRequests.id}/rows/${row}/runs/${statusColumnId}`).send({ input: {} });
    expect(r.status).toBe(201);
    return r.body as { id: string };
  };

  beforeAll(async () => {
    t = await createTestApp();
    fx = await makeBindingFixture();
    wfId = (await adminSql<{ id: string }>(`select id from public.workflows where workspace_id = $1 and key = $2`, [fx.ws, fx.workflowKey]))[0].id;
    statusColumnId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'status'`, [fx.purchaseRequests.id]))[0].id;
    summary = t.app.get<RunSummaryPort>(RUN_SUMMARY);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the engine binds RUN_SUMMARY: latest run per row and status column', async () => {
    const run = await startOn(fx.prIds.south1);
    const m = await summary.latestByRows(ctxOf('alice'), fx.purchaseRequests.id, [fx.prIds.south1, fx.prIds.south2]);
    expect(m[fx.prIds.south1][statusColumnId]).toEqual([expect.objectContaining({ id: run.id, workflowId: wfId, status: 'running', rowId: fx.prIds.south1, statusColumnId, state: expect.objectContaining({ key: 'draft' }) })]);
    expect(m[fx.prIds.south2]).toBeUndefined(); // a row without runs is absent
    expect(await summary.latestByRows(ctxOf('alice'), fx.purchaseRequests.id, [])).toEqual({});
  });

  test('a restarted row reports only its newest run', async () => {
    const first = (await as('alice').post(`/v1/runs/${(await summary.latestByRows(ctxOf('alice'), fx.purchaseRequests.id, [fx.prIds.south1]))[fx.prIds.south1][statusColumnId][0].id}/cancel`).send({})).body as { id: string };
    await adminSql(`update public.table_workflows set restart_policy = 'when_final' where workspace_id = $1 and workflow_id = $2`, [fx.ws, wfId]);
    const second = await startOn(fx.prIds.south1);
    expect(second.id).not.toBe(first.id);
    const runs = (await summary.latestByRows(ctxOf('alice'), fx.purchaseRequests.id, [fx.prIds.south1]))[fx.prIds.south1][statusColumnId];
    expect(runs.map((r) => r.id)).toEqual([second.id]);
  });

  test('only runs the caller may read are summarised, in their own workspace', async () => {
    const north = await startOn(fx.prIds.north1);
    const rows = [fx.prIds.south1, fx.prIds.north1];
    const ids = async (u: 'alice' | 'carol' | 'erin' | 'frank') => Object.keys(await summary.latestByRows(ctxOf(u), fx.purchaseRequests.id, rows)).sort();
    expect(await ids('alice')).toEqual([...rows].sort());
    expect(await ids('erin')).toEqual([fx.prIds.south1]); // region-scoped to south
    expect(await ids('frank')).toEqual([]); // no access to the table
    // another workspace sees nothing of these runs, even by their row ids
    const other = await makeWorkspace('alice');
    expect(await summary.latestByRows({ ...ctxOf('alice'), workspaceId: other.id }, fx.purchaseRequests.id, rows)).toEqual({});
    expect(await summary.chain({ ...ctxOf('alice'), workspaceId: other.id }, north.id)).toEqual({ depth: 0, rootRunId: null });
  });

  test('chain returns depth and rootRunId of a child run', async () => {
    const parent = (await summary.latestByRows(ctxOf('alice'), fx.purchaseRequests.id, [fx.prIds.south1]))[fx.prIds.south1][statusColumnId][0];
    expect(await summary.chain(ctxOf('alice'), parent.id)).toEqual({ depth: 0, rootRunId: parent.id });
    const child = await t.app.get(StartRunService).start(ctxOf('alice'), {
      workflowId: wfId,
      input: {},
      rowRef: { tableId: fx.purchaseRequests.id, rowId: fx.prIds.south2 },
      startedBy: SEED.users.alice,
      parent: { runId: parent.id, rootRunId: parent.id, depth: 0 },
    });
    expect(await summary.chain(ctxOf('alice'), child.id)).toEqual({ depth: 1, rootRunId: parent.id });
    expect(await summary.chain(ctxOf('frank'), child.id)).toEqual({ depth: 0, rootRunId: null }); // unreadable
    expect(await summary.chain(ctxOf('alice'), randomUUID())).toEqual({ depth: 0, rootRunId: null });
    expect(await summary.chain(ctxOf('alice'), 'not-a-uuid')).toEqual({ depth: 0, rootRunId: null });
  });
});
