// LIM-UNPUBLISH-T1: `retired` is a first-class workflow version status that nothing mishandles. A retired version keeps running
// its open runs, so the column rename sees it like an archived one; adoption never targets it; only a running run keeps it live.
// Fictional data only. Tags `[engine]`, `[platform]`.
import { uuidv7, type TypeSchema } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { liveVersionIds } from '../../src/modules/engine/workflow-caller-checks';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { addStatusColumnForTest } from '../support/query-fixture';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

const qtyIn: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' } } };

let t: TestApp;
let db: DbService;
beforeAll(async () => {
  t = await createTestApp();
  db = t.app.get(DbService);
  jest.spyOn(t.app.get(RateLimitService), 'take').mockResolvedValue({ allowed: true, retryAfterSeconds: 0 } as never);
});
afterAll(async () => {
  jest.restoreAllMocks();
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] rename column with a retired workflow version', () => {
  let n = 0;
  /** A table with `amount`, and a workflow `parcel_intake_<n>` whose version 1 maps it, then archived by a second published version 2. */
  async function fixture(statusOfV1: 'archived' | 'retired') {
    const ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const key = `shipments_${++n}`;
    const tb = await makeTable(ws, 'alice', key, [colReq('text', { key: 'label' }), colReq('number', { key: 'amount' })]);
    const wf = await makeWorkflow(ws, 'alice', {
      key: `parcel_intake_${n}`,
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', inputSchema: qtyIn, mappings: { amount: { column: 'amount' } } }],
      binding: { tableId: tb.id, statusColumn: { key: `stage_${n}`, label: 'Stage' } },
    });
    const v1 = wf.versionId;
    // version 2 replaces version 1 as the published one; version 1 is archived by the publish and then, for the retired case, set to retired
    const d = (await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`)).body as { id: string };
    expect((await as('alice').post(`/v1/workflow-versions/${d.id}/publish`)).status).toBe(200);
    expect((await adminSql<{ status: string }>(`select status from public.workflow_versions where id = $1`, [v1]))[0]!.status).toBe('archived');
    if (statusOfV1 === 'retired') await adminSql(`update public.workflow_versions set status = 'retired' where id = $1`, [v1]);
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 1, $2, $3, 'running')`, [ws, wf.workflowId, v1]);
    const amountId = tb.columns.find((c) => c.key === 'amount')!.id;
    return { ws, wf, v1, amountId, wfKey: `parcel_intake_${n}` };
  }
  const rename = (id: string, key: string) => as('alice').post(`/v1/columns/${id}/rename`).send({ key });

  test.each(['archived', 'retired'] as const)('rename column: a %s version with an open run blocks the rename', async (status) => {
    const f = await fixture(status);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.body.code, r.body.details?.reason, r.body.details?.workflows]).toEqual([409, 'conflict', 'open_runs', [f.wfKey]]);
    expect((await adminSql<{ key: string }>(`select key from public.data_columns where id = $1`, [f.amountId]))[0]!.key).toBe('amount');
  });

  test('rename column: a retired version with an open run blocks like an archived one', async () => {
    const [a, r] = [await fixture('archived'), await fixture('retired')];
    const [ra, rr] = [await rename(a.amountId, 'qty'), await rename(r.amountId, 'qty')];
    expect([rr.status, rr.body.details?.reason]).toEqual([ra.status, ra.body.details?.reason]);
    // the dry run lists the same blocker
    const dry = await as('alice').post(`/v1/columns/${r.amountId}/rename`).send({ key: 'qty', dryRun: true });
    expect(dry.body.blockers).toEqual([`workflow:${r.wfKey}`]);
    // once the run is over the rename goes through for both
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where workflow_id = any($1::uuid[])`, [[a.wf.workflowId, r.wf.workflowId]]);
    expect((await rename(a.amountId, 'qty')).status).toBe(200);
    expect((await rename(r.amountId, 'qty')).status).toBe(200);
  });

  test('rename column: a retired version with no open run is ignored', async () => {
    const f = await fixture('retired');
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where workflow_id = $1`, [f.wf.workflowId]);
    const r = await rename(f.amountId, 'qty');
    expect([r.status, r.status === 200 ? '' : r.body.code]).toEqual([200, '']);
    const rows = await adminSql<{ id: string; status: string; m: Record<string, unknown> }>(
      `select v.id, v.status, (select t.mappings from public.transitions t where t.version_id = v.id and t.key = 'go') m from public.workflow_versions v where v.workflow_id = $1 order by v.version`, [f.wf.workflowId]);
    // the retired version is frozen with the old key (a run could still be on it)
    expect(rows[0]!.status).toBe('retired');
    expect(rows[0]!.m).toEqual({ amount: { column: 'amount' } });
    // the rename republished the workflow: version 2 is archived (unchanged) and version 3 carries the new key
    expect(rows.map((v) => v.status)).toEqual(['retired', 'archived', 'published']);
    expect(rows[2]!.m).toEqual({ amount: { column: 'qty' } });
  });
});

describe('[engine] a retired version in adoption and liveness', () => {
  let ws: string;
  let tableId: string;
  let wf: WorkflowFixture;
  let key: string;
  let batchId: string;
  const base = () => `/v1/workspaces/${ws}/migration`;
  const bearer = () => ({ authorization: `Bearer ${key}` });

  beforeAll(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    tableId = (await makeTable(ws, 'alice', `claims_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    await addStatusColumnForTest(tableId, 'stage', ['draft', 'review', 'done']);
    wf = await makeWorkflowFixture(ws, {
      status: 'draft',
      states: ['draft', 'review', 'done'],
      transitions: [{ key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'review' }, { key: 'finish', allowedRoles: ['member'], from: 'review', to: 'done' }],
      bindTo: { tableId, statusColumnKey: 'stage' },
    });
    await adminSql(`update public.states set kind = 'final' where workspace_id = $1 and id = $2`, [ws, wf.states.done]);
    await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, wf.versionId]);
    await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
    expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
    key = ((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] })).body as { key: string }).key;
    const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind: 'runs', tableId, source: 'legacy-a' });
    expect(b.status).toBe(201);
    batchId = (b.body as { id: string }).id;
  });

  const setStatus = (status: string) => adminSql(`update public.workflow_versions set status = $2 where id = $1`, [wf.versionId, status]);
  const importRow = async (): Promise<string> => {
    const id = uuidv7();
    const rb = (await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId, source: 'legacy-a' })).body as { id: string };
    expect((await http().post(`${base()}/batches/${rb.id}/rows`).set(bearer()).send({ rows: [{ id, values: { name: 'r' } }] })).status).toBe(200);
    return id;
  };
  const adopt = (rowId: string) =>
    http().post(`${base()}/batches/${batchId}/runs`).set(bearer()).send({ items: [{ workflowId: wf.id, rowId, stateKey: 'review', versionNo: 1, startedAt: new Date(Date.now() - 48 * 3_600_000).toISOString() }] });
  const reasons = (b: unknown): string[] => ((b as { details?: { items?: { reason: string }[] } }).details?.items ?? []).map((i) => i.reason);

  test('adoption by versionNo: a retired version is version_not_usable, an archived one is usable', async () => {
    await setStatus('retired');
    const refused = await adopt(await importRow());
    expect(refused.status).toBe(422);
    expect(reasons(refused.body)).toEqual(['version_not_usable']);
    await setStatus('archived');
    const row = await importRow();
    const ok = await adopt(row);
    expect([ok.status, ok.body]).toEqual([200, { adopted: 1, unchanged: 0, moved: 0 }]);
    await setStatus('published');
  });

  test('liveVersionIds: a retired version is live only while it has a running run', async () => {
    const ctx = { workspaceId: ws, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-lim-t1' };
    await setStatus('retired');
    await adminSql(`update public.workflows set published_version_id = null where id = $1`, [wf.id]);
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where workflow_id = $1`, [wf.id]);
    const live = () => db.withTenantRead(ctx, (tx) => liveVersionIds(tx, ws, [wf.versionId]));
    expect(await live()).toEqual([]);
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 900, $2, $3, 'running')`, [ws, wf.id, wf.versionId]);
    expect(await live()).toEqual([wf.versionId]);
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where workflow_id = $1`, [wf.id]);
    expect(await live()).toEqual([]);
  });
});
