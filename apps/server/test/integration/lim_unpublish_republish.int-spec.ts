// LIM-UNPUBLISH-T2: after an unpublish to "none" (pointer null, last version retired) a new draft copies the last version, not a blank graph,
// and the hub-scope guard on publish still compares against that last version. Fictional data only. Tags `[engine]`, `[access]`.
import type { JsonLogic } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, defineAttr, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, retireForTest } from '../support/factories';
import { as } from '../support/http';
import type { SeedUser } from '../support/tokens';

jest.setTimeout(120_000);

const hubIsMine: JsonLogic = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };
type Graph = { states: { key: string }[]; transitions: { id: string; key: string; hubScope: unknown }[] };

describe('[engine] create draft and publish after an unpublish to none', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let n = 0;

  const graphOf = async (versionId: string): Promise<Graph> => (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as Graph;
  const draftOf = async (user: SeedUser, workflowId: string): Promise<string> => {
    const d = await as(user).post(`/v1/workflows/${workflowId}/draft`).send({});
    expect(d.status).toBe(200);
    return (d.body as { id: string }).id;
  };
  const publish = (user: SeedUser, versionId: string) => as(user).post(`/v1/workflow-versions/${versionId}/publish`).send({});
  const pointerOf = async (workflowId: string) => (await adminSql<{ p: string | null }>(`select published_version_id as p from public.workflows where id = $1`, [workflowId]))[0]!.p;
  /** A published parcel_intake workflow bound to shipments; `t_hub` carries a hub scope (written with the lock trigger off). */
  const scopedWorkflow = async (scoped = true): Promise<{ workflowId: string; versionId: string }> => {
    const w = await makeWorkflow(ws, 'alice', {
      key: `parcel_intake_${++n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 't_hub', name: 'Hub', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId, statusColumn: { key: `stage_${n}`, label: 'Stage' } },
    });
    if (!scoped) return w;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 't_hub'`, [w.versionId, JSON.stringify(hubIsMine)]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    return w;
  };

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    await addRole(ws, 'approver', []);
    await grantPermissionRole(ws, 'carol', 'designer', ['design_workflows', 'publish_workflows']);
    await defineAttr(ws, 'hub', 'text');
    tableId = (await makeTable(ws, 'alice', 'shipments_republish', [colReq('text', { key: 'hub' })])).id;
  }, 60_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('createDraft after unpublish copies the retired graph, not a blank one', async () => {
    const w = await scopedWorkflow();
    await retireForTest(w.versionId);
    expect(await pointerOf(w.workflowId)).toBeNull();
    const draft = await draftOf('alice', w.workflowId);
    const g = await graphOf(draft);
    expect(g.states.map((s) => s.key).sort()).toEqual(['done', 'review', 'start']);
    expect(g.transitions.map((x) => x.key).sort()).toEqual(['submit', 't_hub']);
    expect(g.transitions.find((x) => x.key === 't_hub')!.hubScope).toEqual(hubIsMine);
  });

  test('createDraft on a never-published workflow still makes the default start/done graph', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: `fee_review_${++n}`, name: 'Fee review' });
    expect(r.status).toBeLessThan(300);
    const draft = await draftOf('alice', (r.body as { id: string }).id);
    const g = await graphOf(draft);
    expect(g.states.map((s) => s.key).sort()).toEqual(['done', 'start']);
    expect(g.transitions.map((x) => x.key)).toEqual(['finish']);
  });

  test('createDraft after unpublish copies the highest-numbered non-draft version, not an older one', async () => {
    const w = await scopedWorkflow(false);
    const d2 = await draftOf('alice', w.workflowId);
    const extra = await as('alice').post(`/v1/workflow-versions/${d2}/transitions`).send({ key: 'escalate', name: 'Escalate', fromStateKey: 'review', toStateKey: 'done' });
    expect(extra.status).toBeLessThan(300);
    expect((await publish('alice', d2)).status).toBe(200);
    await retireForTest(d2);
    const g = await graphOf(await draftOf('alice', w.workflowId));
    expect(g.transitions.map((x) => x.key)).toContain('escalate');
  });

  test('publish after unpublish-to-none still refuses a dropped hub scope for a non-admin (not_grantable)', async () => {
    const w = await scopedWorkflow();
    await retireForTest(w.versionId);
    const draft = await draftOf('carol', w.workflowId);
    const hub = (await graphOf(draft)).transitions.find((x) => x.key === 't_hub')!;
    expect((await as('carol').delete(`/v1/transitions/${hub.id}`)).status).toBeLessThan(300);
    const refused = await publish('carol', draft);
    expect([refused.status, refused.body.code]).toEqual([403, 'not_grantable']);
    expect(await pointerOf(w.workflowId)).toBeNull();
  });

  test('publish after unpublish-to-none lets an owner drop the hub scope and audits workflow.hub_scope_changed', async () => {
    const w = await scopedWorkflow();
    await retireForTest(w.versionId);
    const draft = await draftOf('alice', w.workflowId);
    const hub = (await graphOf(draft)).transitions.find((x) => x.key === 't_hub')!;
    expect((await as('alice').delete(`/v1/transitions/${hub.id}`)).status).toBeLessThan(300);
    expect((await publish('alice', draft)).status).toBe(200);
    expect(await pointerOf(w.workflowId)).toBe(draft);
    const audit = await adminSql<{ data: { transitions: { key: string; before: unknown; after: unknown }[] } }>(
      `select data from audit_log where workspace_id = $1 and action = 'workflow.hub_scope_changed' and target_id = $2`,
      [ws, draft],
    );
    expect(audit[0]!.data.transitions).toEqual([{ key: 't_hub', before: hubIsMine, after: null }]);
  });

  test('publish with pointer set is unchanged', async () => {
    const w = await scopedWorkflow();
    const draft = await draftOf('carol', w.workflowId);
    const hub = (await graphOf(draft)).transitions.find((x) => x.key === 't_hub')!;
    expect((await as('carol').delete(`/v1/transitions/${hub.id}`)).status).toBeLessThan(300);
    const refused = await publish('carol', draft);
    expect([refused.status, refused.body.code]).toEqual([403, 'not_grantable']);
    expect(await pointerOf(w.workflowId)).toBe(w.versionId);
  });
});
