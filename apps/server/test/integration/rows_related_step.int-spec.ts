import { RUN_SUMMARY, type RunSummaryPort } from '../../src/modules/rows/ports';
import { createTestApp, type TestApp } from '../support/app';
import { type BindingFixture, makeBindingFixture } from '../support/binding-fixture';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, setColumnLevel } from '../support/factories';
import { as } from '../support/http';

// CE-O6: GET /v1/tables/:id/rows/:rowId/related?kind=step (the newest run per workflow binding, through the RUN_SUMMARY port).

jest.setTimeout(60_000);

let t: TestApp;
let fx: BindingFixture;
let statusColumnId: string;
let port: RunSummaryPort;
beforeAll(async () => {
  t = await createTestApp();
  fx = await makeBindingFixture();
  statusColumnId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'status'`, [fx.purchaseRequests.id]))[0]!.id;
  port = t.app.get<RunSummaryPort>(RUN_SUMMARY);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const step = (user: 'alice' | 'carol' | 'dave' | 'erin' | 'frank', row: string, q = '') => as(user).get(`/v1/tables/${fx.purchaseRequests.id}/rows/${row}/related?kind=step${q}`);
const startOn = async (row: string): Promise<{ id: string }> => {
  const r = await as('alice').post(`/v1/tables/${fx.purchaseRequests.id}/rows/${row}/runs/${statusColumnId}`).send({ input: {} });
  expect(r.status).toBe(201);
  return r.body as { id: string };
};

describe('[rows] related rows: step', () => {
  test('one group per workflow binding: null before a run, then the newest run (state ref only)', async () => {
    const before = await step('alice', fx.prIds.south1);
    expect(before.status).toBe(200);
    expect(before.body.groups).toEqual([{ group: { kind: 'step', key: statusColumnId, label: 'status' }, latest: null }]);

    const run = await startOn(fx.prIds.south1);
    const after = await step('alice', fx.prIds.south1);
    expect(after.body.groups).toHaveLength(1);
    const latest = after.body.groups[0].latest as { type: string; run: Record<string, unknown> };
    expect(latest.type).toBe('run');
    expect(latest.run).toMatchObject({ id: run.id, runNo: expect.any(Number), status: 'running', state: expect.objectContaining({ key: 'draft' }) });
    expect(Object.keys(latest.run).sort()).toEqual(['id', 'runNo', 'startedAt', 'state', 'status', 'updatedAt', 'workflowId', 'workflowName']);
    expect(after.body.groups[0].history).toBeUndefined();
    expect(JSON.stringify(after.body)).not.toMatch(/total|count/i);

    // a restart: only the newest run shows
    await as('alice').post(`/v1/runs/${run.id}/cancel`).send({});
    await adminSql(`update public.table_workflows set restart_policy = 'when_final' where workspace_id = $1 and status_column_id = $2`, [fx.ws, statusColumnId]);
    const second = await startOn(fx.prIds.south1);
    expect((await step('alice', fx.prIds.south1)).body.groups[0].latest.run.id).toBe(second.id);
  });

  test('a key selects one binding; another key gives no group', async () => {
    expect((await step('alice', fx.prIds.south2, `&key=${statusColumnId}`)).body.groups).toHaveLength(1);
    expect((await step('alice', fx.prIds.south2, '&key=00000000-0000-4000-8000-000000000000')).body).toEqual({ groups: [] });
  });

  test('history=all needs the status column as key; a cursor needs history=all', async () => {
    for (const q of [`&history=all`, `&history=all&limit=1`, `&cursor=x`, `&key=${statusColumnId}&cursor=x`]) {
      const r = await step('alice', fx.prIds.south1, q);
      expect([q, r.status, r.body.code]).toEqual([q, 422, 'validation_failed']);
    }
  });

  test('history=all with the key: the newest run as latest and the row\'s state path, newest first, refs and time only; paged through the port', async () => {
    const row = fx.prIds.north1;
    await startOn(row);
    const r = await step('alice', row, `&key=${statusColumnId}&history=all`);
    expect(r.status).toBe(200);
    const g = r.body.groups[0];
    expect(g.group).toMatchObject({ kind: 'step', key: statusColumnId });
    expect(g.latest.type).toBe('run');
    expect(g.history.length).toBeGreaterThan(0);
    expect(g.history[0]).toMatchObject({ type: 'step', toState: { key: expect.any(String), name: expect.any(String) }, at: expect.any(String) });
    expect(Object.keys(g.history[0]).sort()).toEqual(['actorId', 'actorKind', 'at', 'fromState', 'kind', 'runId', 'runNo', 'toState', 'transitionKey', 'type'].sort());
    expect(g.nextCursor).toBeNull();
    const spy = jest.spyOn(port, 'history').mockResolvedValueOnce({ items: [], nextCursor: 'c2' });
    const p = await step('alice', row, `&key=${statusColumnId}&history=all&limit=3`);
    expect(spy.mock.calls[0]![4]).toEqual({ limit: 3 });
    expect(p.body.groups[0].nextCursor).toBe('c2');
    const spy2 = jest.spyOn(port, 'history').mockResolvedValueOnce({ items: [], nextCursor: null });
    const q = await step('alice', row, `&key=${statusColumnId}&history=all&limit=3&cursor=c2`);
    expect(spy2.mock.calls.at(-1)![4]).toEqual({ limit: 3, cursor: 'c2' });
    expect(q.body.groups[0].latest).toBeNull();
    expect((await step('alice', row, `&key=${statusColumnId}&history=all&cursor=not-a-cursor`)).status).toBe(422);
  });

  test('the row must be readable: no access to the table, or a row outside the reader\'s scope, is 404', async () => {
    expect((await step('frank', fx.prIds.south1)).status).toBe(404);
    expect((await step('erin', fx.prIds.north1)).status).toBe(404);
    expect((await step('erin', fx.prIds.south1)).status).toBe(200);
  });

  test('a status column hidden from the reader has no group, and no trace of one', async () => {
    await startOn(fx.prIds.south2);
    expect((await step('carol', fx.prIds.south2)).body.groups).toHaveLength(1);
    await setColumnLevel(fx.ws, fx.purchaseRequests.id, 'status', 'viewer', 'hidden');
    const r = await step('carol', fx.prIds.south2);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ groups: [] });
    expect((await step('carol', fx.prIds.south2, `&key=${statusColumnId}`)).body).toEqual({ groups: [] });
  });

  test('a run the reader may not read is not shown (group stays, latest null); nothing but the summary fields is passed on', async () => {
    const run = await startOn(fx.prIds.southApproved);
    const spy = jest.spyOn(port, 'latestByRows').mockResolvedValueOnce({});
    const none = await step('dave', fx.prIds.southApproved);
    expect(none.body.groups).toEqual([{ group: { kind: 'step', key: statusColumnId, label: 'status' }, latest: null }]);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: fx.ws }), fx.purchaseRequests.id, [fx.prIds.southApproved]);

    jest.spyOn(port, 'latestByRows').mockResolvedValueOnce({
      [fx.prIds.southApproved]: {
        [statusColumnId]: [
          { id: run.id, runNo: 7, workflowId: 'w', workflowName: 'Approval', status: 'completed', state: null, tableId: fx.purchaseRequests.id, rowId: fx.prIds.southApproved, statusColumnId, startedBy: 'secret-user', startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
        ],
      },
    });
    const shown = await step('dave', fx.prIds.southApproved);
    expect(shown.body.groups[0].latest).toEqual({ type: 'run', run: { id: run.id, runNo: 7, workflowId: 'w', workflowName: 'Approval', status: 'completed', state: null, startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' } });
    expect(JSON.stringify(shown.body)).not.toContain('secret-user');
  });

  // last: it deletes the status column of the shared fixture, the binding row stays listed
  test('a deleted status column with its binding still listed has no group, and no trace of one', async () => {
    await startOn(fx.prIds.north2);
    expect((await step('alice', fx.prIds.north2)).body.groups).toHaveLength(1);
    await adminSql(`update public.data_columns set deleted_at = now(), hidden = true, physical_name = 'd_' || replace(id::text, '-', '') where id = $1`, [statusColumnId]);
    expect((await adminSql(`select 1 from public.table_workflows where status_column_id = $1`, [statusColumnId])).length).toBeGreaterThan(0);
    const r = await step('alice', fx.prIds.north2);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ groups: [] });
    expect((await step('alice', fx.prIds.north2, `&key=${statusColumnId}`)).body).toEqual({ groups: [] });
  });

  // last: it lowers the status column for the viewer role for the rest of the file
  test('history is the reader\'s: a hidden status column has no group, a row out of scope is 404, and the port is not asked', async () => {
    const row = fx.prIds.south2;
    expect((await step('erin', fx.prIds.north1, `&key=${statusColumnId}&history=all`)).status).toBe(404);
    await setColumnLevel(fx.ws, fx.purchaseRequests.id, 'status', 'viewer', 'hidden');
    const spy = jest.spyOn(port, 'history');
    expect((await step('carol', row, `&key=${statusColumnId}&history=all`)).body).toEqual({ groups: [] });
    expect(spy).not.toHaveBeenCalled();
  });
});
