// Security: GET /v1/workflow-versions/:id and GET /v1/workflows/:id for members without design rights. Drafts are hidden (404)
// and a published version comes back with its sensitive definition (emitters, signal URLs, checks, start checks/effects)
// removed; design rights (admin, design_workflows, workflow_access.can_design) get the full graph.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, dropAccessGrants, dropCreatedWorkspaces, makeAccessGrant, grantPermissionRole, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[security] workflow graph redaction for non-designers', () => {
  let t: TestApp;
  let ws: string;
  let wfId: string;
  let publishedId: string;
  let draftId: string;
  let emitterId: string;
  let boundId: string;
  let openId: string;
  let tableId: string;
  const HOSTILE = ['HOSTILECHECK', 'HOSTILECOND', 'HOSTILESTARTCHECK', 'HOSTILEBINDCOND', 'HOSTILEBINDCHECK', 'HOSTILEACCESSCOND', 'hostileescrole', 'hostiletimerrole', 'secret-config'];
  const check = (v: string) => ({ key: 'c1', label: 'C', rule: { '==': [{ var: v }, 1] }, message: 'm', severity: 'block' });

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    const w = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'redact_wf', name: 'Redact' });
    expect(w.status).toBe(201);
    wfId = w.body.id;
    publishedId = w.body.versions[0].id;
    const em = await as('alice').post(`/v1/workflow-versions/${publishedId}/emitters`).send({
      emitOn: 'state_enter', target: 'notify', config: { to: { kind: 'admins' }, title: 'secret-config' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, stateKey: 'done',
    });
    expect(em.status).toBe(201);
    emitterId = em.body.id;
    await addRole(ws, 'hostileescrole', []);
    await addRole(ws, 'hostiletimerrole', []);
    const g0 = (await as('alice').get(`/v1/workflow-versions/${publishedId}`)).body;
    const tid = g0.transitions[0].id as string;
    const patched = await as('alice').patch(`/v1/transitions/${tid}`).send({ checks: [check('HOSTILECHECK')] });
    expect(patched.status).toBe(200);
    const acc = await as('alice').put(`/v1/transitions/${tid}/access`).send({
      allowedRoles: ['member', 'hostiletimerrole'], condition: { '==': [{ var: 'HOSTILECOND' }, 1] }, requireAssignee: false, fourEyes: null, escalateAfterHours: 2, escalationRoles: ['hostileescrole'],
    });
    expect(acc.status).toBe(200);
    expect((await as('alice').patch(`/v1/workflow-versions/${publishedId}`).send({ startChecks: [check('HOSTILESTARTCHECK')] })).status).toBe(200);
    expect((await as('alice').post(`/v1/workflow-versions/${publishedId}/publish`)).status).toBe(200);
    // a bound workflow whose binding carries a start condition and start checks; its transition is open to members
    const tbl = await makeTable(ws, 'alice', 'redact_tbl');
    tableId = tbl.id;
    const bound = await as('alice').post(`/v1/tables/${tbl.id}/workflows`).send({
      workflowKey: 'redact_bound', workflowName: 'Bound', statusColumn: { key: 'st', label: 'St' }, startPolicy: 'manual', restartPolicy: 'never',
      startCondition: { '==': [{ var: 'HOSTILEBINDCOND' }, 1] }, startChecks: [check('HOSTILEBINDCHECK')],
    });
    expect(bound.status).toBe(201);
    boundId = (bound.body as { workflowId: string }).workflowId;
    const bw = (await as('alice').get(`/v1/workflows/${boundId}`)).body;
    const bv = bw.versions[0].id as string;
    const bt = (await as('alice').get(`/v1/workflow-versions/${bv}`)).body.transitions[0].id as string;
    expect((await as('alice').put(`/v1/transitions/${bt}/access`).send({ allowedRoles: ['member'], condition: { '==': [{ var: 'HOSTILEACCESSCOND' }, 1] }, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] })).status).toBe(200);
    expect((await as('alice').post(`/v1/workflow-versions/${bv}/publish`)).status).toBe(200);
    openId = bv;
    const d = await as('alice').post(`/v1/workflows/${wfId}/draft`);
    expect(d.status).toBe(200);
    draftId = d.body.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a designer (admin) gets the full graph of the draft and of the published version', async () => {
    const draft = await as('alice').get(`/v1/workflow-versions/${draftId}`);
    expect(draft.status).toBe(200);
    expect(draft.body.version.status).toBe('draft');
    const pub = await as('alice').get(`/v1/workflow-versions/${publishedId}`);
    expect(pub.status).toBe(200);
    expect(pub.body.emitters.map((e: { id: string }) => e.id)).toEqual([emitterId]);
    expect(pub.body.emitters[0].config).toMatchObject({ title: 'secret-config' });
  });

  test('a member without design rights gets 404 on a draft', async () => {
    const r = await as('carol').get(`/v1/workflow-versions/${draftId}`);
    expect(r.status).toBe(404);
  });

  test('a member without design rights gets the published graph with the sensitive config removed', async () => {
    const r = await as('carol').get(`/v1/workflow-versions/${publishedId}`);
    expect(r.status).toBe(200);
    expect(r.body.states.map((s: { key: string }) => s.key)).toEqual(['start', 'done']);
    expect(r.body.transitions.map((x: { key: string }) => x.key)).toEqual(['finish']);
    expect(r.body.emitters).toEqual([]);
    expect(r.body.version.startChecks).toBeUndefined();
    expect(r.body.version.startEffects).toBeUndefined();
    expect(r.body.workflow.draftVersionId).toBeNull();
    expect(r.body.states.every((s: { signalUrl: unknown }) => s.signalUrl === null)).toBe(true);
    expect(r.body.transitions.every((x: { checks: unknown[]; preCalls: unknown[]; commitEffects: unknown[] }) => x.checks.length + x.preCalls.length + x.commitEffects.length === 0)).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('secret-config');
  });

  test('no planted secret (checks, conditions, start checks, binding, role lists, escalation and timer roles) appears in any non-designer response', async () => {
    const bodies = [
      (await as('carol').get(`/v1/workflow-versions/${publishedId}`)).body,
      (await as('carol').get(`/v1/workflow-versions/${openId}`)).body,
      (await as('carol').get(`/v1/workflows/${wfId}`)).body,
      (await as('carol').get(`/v1/workflows/${boundId}`)).body,
    ];
    const tableRead = await as('carol').get(`/v1/tables/${tableId}`);
    expect(tableRead.status).toBe(200);
    expect(tableRead.body.workflows).toHaveLength(1);
    expect(tableRead.body.workflows[0]).toMatchObject({ startCondition: null, startChecks: [] });
    const mine = await as('carol').get(`/v1/tables/${tableId}/my-access`);
    expect(Object.values(mine.body.transitions as Record<string, { hasCondition: boolean }[]>).flat().some((x) => x.hasCondition === true)).toBe(true);
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: {} });
    expect(row.status).toBe(201);
    const detail = await as('carol').get(`/v1/tables/${tableId}/rows/${row.body.id}`);
    expect(detail.status).toBe(200);
    bodies.push(tableRead.body, mine.body, detail.body);
    for (const b of bodies) {
      const text = JSON.stringify(b);
      for (const h of HOSTILE) expect(text).not.toContain(h);
    }
    const g = bodies[0];
    expect(g.transitions[0]).toMatchObject({ condition: null, allowedRoles: [], escalationRoles: [], fourEyes: null });
    expect(g.timers.every((tm: { roles: string[] }) => tm.roles.length === 0)).toBe(true);
    expect(bodies[1].binding).toMatchObject({ startCondition: null, startChecks: [], startEffects: [] });
    // the table's own read keeps the rules for a designer, and the list hides draft pointers
    const designerTable = JSON.stringify((await as('alice').get(`/v1/tables/${tableId}`)).body);
    expect(designerTable).toContain('HOSTILEBINDCOND');
    const list = (await as('carol').get(`/v1/workspaces/${ws}/workflows`)).body as { id: string; draftVersionId: string | null }[];
    expect(list.every((w) => w.draftVersionId === null)).toBe(true);
    expect(list.map((w) => w.id)).toContain(wfId);
    // the designer still sees everything
    const full = JSON.stringify((await as('alice').get(`/v1/workflow-versions/${publishedId}`)).body);
    for (const h of ['HOSTILECHECK', 'HOSTILECOND', 'HOSTILESTARTCHECK', 'hostileescrole', 'hostiletimerrole']) expect(full).toContain(h);
  });

  test('§6.2: a member who cannot view runs, start, or hold an allowed role gets 404 on a published version and on the workflow', async () => {
    const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'closed_wf', name: 'Closed' })).body;
    const v = wf.versions[0].id as string;
    const tid = (await as('alice').get(`/v1/workflow-versions/${v}`)).body.transitions[0].id as string;
    await addRole(ws, 'closedrole', []);
    expect((await as('alice').put(`/v1/transitions/${tid}/access`).send({ allowedRoles: ['closedrole'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] })).status).toBe(200);
    expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(200);
    expect((await as('carol').get(`/v1/workflow-versions/${v}`)).status).toBe(404);
    expect((await as('carol').get(`/v1/workflows/${wf.id}`)).status).toBe(404);
    expect((await as('carol').get(`/v1/workspaces/${ws}/workflows`)).body.map((w: { id: string }) => w.id)).not.toContain(wf.id);
    expect((await as('alice').get(`/v1/workflow-versions/${v}`)).status).toBe(200);
  });

  test('break-glass is never a designer: no draft, and the published graph stays redacted', async () => {
    const grant = await makeAccessGrant('quinn', ws, { includeHidden: 'approved' });
    try {
      const bg = (path: string) => as('quinn').get(path).set('x-wb-break-glass', grant.id);
      expect((await bg(`/v1/workflow-versions/${draftId}`)).status).toBe(404);
      const pub = await bg(`/v1/workflow-versions/${publishedId}`);
      expect(pub.status).toBe(200);
      const text = JSON.stringify(pub.body);
      for (const h of HOSTILE) expect(text).not.toContain(h);
      expect((await bg(`/v1/workspaces/${ws}/roles`)).status).toBe(403);
    } finally {
      await dropAccessGrants();
    }
  });

  test('GET /roles is limited to access managers and designers', async () => {
    expect((await as('carol').get(`/v1/workspaces/${ws}/roles`)).status).toBe(403);
    expect((await as('alice').get(`/v1/workspaces/${ws}/roles`)).status).toBe(200);
  });

  test('GET /v1/workflows/:id hides the draft from non-designers and shows it to designers', async () => {
    const member = await as('carol').get(`/v1/workflows/${wfId}`);
    expect(member.status).toBe(200);
    expect(member.body.versions.map((v: { id: string }) => v.id)).toEqual([publishedId]);
    expect(member.body.draftVersionId).toBeNull();
    const designer = await as('alice').get(`/v1/workflows/${wfId}`);
    expect(designer.body.versions.map((v: { id: string }) => v.id).sort()).toEqual([draftId, publishedId].sort());
    expect(designer.body.draftVersionId).toBe(draftId);
  });

  test('can_design on workflow_access (per workflow) and design_workflows both unlock the full graph', async () => {
    await grantPermissionRole(ws, 'bob', 'designer', []);
    expect((await as('bob').get(`/v1/workflow-versions/${draftId}`)).status).toBe(404);
    const grant = await as('alice').put(`/v1/workflows/${wfId}/access/designer`).send({ canStart: false, startCondition: null, canViewRuns: false, canDesign: true, canPublish: false });
    expect(grant.status).toBe(200);
    expect((await as('bob').get(`/v1/workflow-versions/${draftId}`)).status).toBe(200);
    expect((await as('bob').get(`/v1/workflow-versions/${publishedId}`)).body.emitters).toHaveLength(1);
    await adminSql(`delete from public.workflow_access where workspace_id = $1 and workflow_id = $2`, [ws, wfId]);
    expect((await as('bob').get(`/v1/workflow-versions/${draftId}`)).status).toBe(404);
  });
});
