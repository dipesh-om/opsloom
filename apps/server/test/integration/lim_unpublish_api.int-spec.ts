// LIM-UNPUBLISH-T6: POST /v1/workflow-versions/:id/unpublish and GET .../unpublish-preview over HTTP: permissions, workspace isolation, body validation,
// not_published, preview equals what auto does and takes no write lock, audit. Fictional data only (parcel_intake, shipments). Tag `[engine]`.
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setRoleKeys } from '../support/factories';
import { call, url } from '../support/config-plan';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(240_000);

const STATES = [
  { key: 'start', name: 'Start', kind: 'initial' },
  { key: 'review', name: 'Review', kind: 'normal' },
  { key: 'done', name: 'Done', kind: 'final' },
];
const TRANSITIONS = [
  { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
  { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
];

describe('[engine] unpublish routes', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let n = 0;

  const publish = async (versionId: string) => expect((await as('alice').post(`/v1/workflow-versions/${versionId}/publish`).send({})).status).toBe(200);
  /** v1 archived, v2 published and bound to shipments. */
  const pair = async () => {
    const k = ++n;
    const w = await makeWorkflow(ws, 'alice', { key: `parcel_intake_${k}`, states: STATES as never, transitions: TRANSITIONS as never, binding: { tableId, statusColumn: { key: `stage_${k}`, label: 'Stage' } } });
    const d = await as('alice').post(`/v1/workflows/${w.workflowId}/draft`).send({});
    expect(d.status).toBe(200);
    const v2 = (d.body as { id: string }).id;
    await publish(v2);
    return { workflowId: w.workflowId, v1: w.versionId, v2 };
  };
  const pointerOf = async (workflowId: string) => (await adminSql<{ p: string | null }>(`select published_version_id as p from public.workflows where id = $1`, [workflowId]))[0]!.p;
  const statusOf = async (versionId: string) => (await adminSql<{ s: string }>(`select status as s from public.workflow_versions where id = $1`, [versionId]))[0]!.s;
  const unpublish = (user: Parameters<typeof as>[0], id: string, body: object = {}) => as(user).post(`/v1/workflow-versions/${id}/unpublish`).send(body);

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member' })).id;
    await grantPermissionRole(ws, 'carol', 'releaser', ['design_workflows', 'publish_workflows']);
    await grantPermissionRole(ws, 'dave', 'designer_only', ['design_workflows']);
    await addRole(ws, 'per_wf_publisher', []);
    await setRoleKeys(ws, 'erin', ['per_wf_publisher']);
    tableId = (await makeTable(ws, 'alice', 'shipments_unpublish_api', [colReq('text', { key: 'hub' })])).id;
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('unpublish: a designer without publish right gets 403 missing_permission and nothing changes', async () => {
    const w = await pair();
    const r = await unpublish('dave', w.v2);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'publish_workflows' } });
    expect([await statusOf(w.v2), await pointerOf(w.workflowId)]).toEqual(['published', w.v2]);
    expect((await as('dave').get(`/v1/workflow-versions/${w.v2}/unpublish-preview`)).status).toBe(403);
  });

  test('unpublish: a user with can_publish on that workflow only can unpublish that workflow, not another', async () => {
    const a = await pair();
    const b = await pair();
    const put = await as('alice').put(`/v1/workflows/${a.workflowId}/access/per_wf_publisher`).send({ canStart: false, startCondition: null, canViewRuns: false, canDesign: false, canPublish: true });
    expect(put.status).toBe(200);
    expect((await unpublish('erin', b.v2)).status).toBe(403);
    expect(await statusOf(b.v2)).toBe('published');
    const ok = await unpublish('erin', a.v2);
    expect([ok.status, ok.body.version?.status, ok.body.published?.id]).toEqual([200, 'retired', a.v1]);
  });

  test('unpublish: publish_workflows holder succeeds; a viewer of runs gets 403', async () => {
    const w = await pair();
    expect((await as('alice').put(`/v1/workflows/${w.workflowId}/access/member`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const denied = await unpublish('bob', w.v2);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('missing_permission');
    expect(await statusOf(w.v2)).toBe('published');
    const r = await unpublish('carol', w.v2, { fallback: 'none', reason: 'wrong fee table' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ changed: true, published: null, fallback: { requested: 'none' } });
    // the second call is idempotent
    expect((await unpublish('carol', w.v2)).body).toMatchObject({ changed: false, version: { status: 'retired' } });
  });

  test('unpublish: wrong workspace id in the path is 404, never reveals the version', async () => {
    const w = await pair();
    const r = await unpublish('zed', w.v2);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
    expect(JSON.stringify(r.body)).not.toContain(w.v2);
    expect((await as('zed').get(`/v1/workflow-versions/${w.v2}/unpublish-preview`)).status).toBe(404);
    expect((await unpublish('alice', '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect(await statusOf(w.v2)).toBe('published');
  });

  test('unpublish: bad body (unknown field, reason 501 chars, empty or whitespace-only reason) is 422', async () => {
    const w = await pair();
    for (const body of [{ extra: 1 }, { reason: 'x'.repeat(501) }, { fallback: 'previous' }, { reason: '' }, { reason: '   ' }]) {
      const r = await unpublish('alice', w.v2, body);
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    }
    expect(await statusOf(w.v2)).toBe('published');
    expect((await unpublish('alice', w.v2, { reason: 'x'.repeat(500) })).status).toBe(200);
  });

  test('unpublish: a locked workspace refuses with 403 config_locked (like publish) outside break-glass; the real owner unlock (audited) lets it through; the preview is a read and still works', async () => {
    const w = await pair();
    const setMode = (mode: 'open' | 'locked') => adminSql(`update public.workspaces set config_mode = $2, config_unlocked_until = null where id = $1`, [ws, mode]);
    await setMode('locked');
    try {
      const r = await unpublish('alice', w.v2);
      expect([r.status, r.body.details?.reason]).toEqual([403, 'config_locked']);
      expect([await statusOf(w.v2), await pointerOf(w.workflowId)]).toEqual(['published', w.v2]);
      expect((await as('alice').get(`/v1/workflow-versions/${w.v2}/unpublish-preview`)).status).toBe(200);
      // break-glass, the real mechanism: the owner's POST .../config/unlock (reason required, audited, owners and admins notified)
      expect((await call(t, 'bob', 'post', url({ id: ws }, 'unlock')).send({ minutes: 5, reason: 'fictional stop of a bad version' })).status).toBe(403); // not the owner
      expect((await unpublish('alice', w.v2)).status).toBe(403);
      const u = await call(t, 'alice', 'post', url({ id: ws }, 'unlock')).send({ minutes: 5, reason: 'fictional stop of a bad version' });
      expect([u.status, u.body.mode]).toEqual([200, 'locked']);
      expect((await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'config.unlock'`, [ws])).length).toBe(1);
      expect((await unpublish('alice', w.v2)).status).toBe(200);
      // the window ends: refused again
      await adminSql(`update public.workspaces set config_unlocked_until = now() - interval '1 minute' where id = $1`, [ws]);
      expect((await unpublish('alice', w.v1)).status).toBe(403);
    } finally {
      await setMode('open');
    }
    expect(await statusOf(w.v2)).toBe('retired');
  });

  test('unpublish: archived and draft versions are 409 not_published', async () => {
    const w = await pair();
    const archived = await unpublish('alice', w.v1);
    expect([archived.status, archived.body.code, archived.body.details]).toEqual([409, 'conflict', { reason: 'not_published', status: 'archived' }]);
    const d = await as('alice').post(`/v1/workflows/${w.workflowId}/draft`).send({});
    const draftId = (d.body as { id: string }).id;
    const draft = await unpublish('alice', draftId);
    expect([draft.status, draft.body.code, draft.body.details]).toEqual([409, 'conflict', { reason: 'not_published', status: 'draft' }]);
    expect((await as('alice').get(`/v1/workflow-versions/${draftId}/unpublish-preview`)).status).toBe(409);
    expect(await pointerOf(w.workflowId)).toBe(w.v2);
  });

  test('preview: returns the same gate outcome that auto would produce, writes nothing, and takes no write lock', async () => {
    const w = await pair();
    const before = await adminSql<{ n: string }>(`select count(*) as n from public.audit_log where workspace_id = $1`, [ws]);
    // hold the preview's transaction open? The route commits; assert instead that during the call no row/advisory lock in exclusive mode is left, by running a concurrent preview pair
    const [p1, p2] = await Promise.all([as('carol').get(`/v1/workflow-versions/${w.v2}/unpublish-preview`), as('carol').get(`/v1/workflow-versions/${w.v2}/unpublish-preview`)]);
    expect([p1.status, p2.status]).toEqual([200, 200]);
    expect(p1.body).toMatchObject({
      changed: false,
      version: { id: w.v2, status: 'published' },
      published: { id: w.v1, version: 1 },
      fallback: { requested: 'auto', versionId: w.v1, version: 1, skipped: null },
      openRuns: 0,
      statusSync: 'queued',
      boundTable: { tableId, startPolicy: 'manual', autoStarts: false },
      enabledInvokers: {},
    });
    expect([await statusOf(w.v2), await pointerOf(w.workflowId)]).toEqual(['published', w.v2]);
    expect((await adminSql<{ n: string }>(`select count(*) as n from public.audit_log where workspace_id = $1`, [ws]))[0]!.n).toBe(before[0]!.n);
    // the commit does what the preview said
    const done = await unpublish('carol', w.v2);
    expect(done.body).toMatchObject({ changed: true, published: p1.body.published, fallback: p1.body.fallback, openRuns: p1.body.openRuns, statusSync: p1.body.statusSync });
  });

  test('preview: the lock it waits on is the workflow\'s shared advisory lock (pg_locks while the request is in flight)', async () => {
    const w = await pair();
    // hold an exclusive advisory lock on the workflow key so the preview blocks on it, then read pg_locks for the waiting backend
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`select pg_advisory_xact_lock(hashtextextended('wf:' || $1::text, 0))`, [w.workflowId]);
      const pending = as('carol').get(`/v1/workflow-versions/${w.v2}/unpublish-preview`).then((r) => r);
      let waiting: { mode: string; granted: boolean }[] = [];
      for (let i = 0; i < 100 && waiting.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        waiting = (
          await c.query(`select mode, granted from pg_locks where locktype = 'advisory' and not granted and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`, ['wf:' + w.workflowId])
        ).rows;
      }
      expect(waiting).toEqual([{ mode: 'ShareLock', granted: false }]);
      await c.query('commit');
      expect((await pending).status).toBe(200);
    } finally {
      c.release();
    }
  });

  test('audit: workflow.unpublished appears in GET /audit with the actor and no field values', async () => {
    const w = await pair();
    expect((await unpublish('carol', w.v2, { reason: 'wrong fee table in v2' })).status).toBe(200);
    const r = await as('alice').get(`/v1/workspaces/${ws}/audit?action=workflow.unpublished&target=${w.v2}`);
    expect(r.status).toBe(200);
    const items = (r.body as { items: { actorId: string; targetType: string; targetId: string; data: Record<string, unknown> }[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ actorId: SEED.users.carol, targetType: 'workflow_version', targetId: w.v2, data: { workflowId: w.workflowId, version: 2, fallbackVersionId: w.v1, source: 'api', reason: 'wrong fee table in v2' } });
    expect(Object.keys(items[0]!.data).sort()).toEqual(['boundTableId', 'enabledInvokers', 'fallbackVersion', 'fallbackVersionId', 'openRuns', 'reason', 'requested', 'source', 'startPolicy', 'version', 'workflowId']);
  });

});
