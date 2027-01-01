import { RUN_SUMMARY, type RunSummaryPort } from '../../src/modules/rows/ports';
import { createTestApp, type TestApp } from '../support/app';
import { type BindingFixture, makeBindingFixture } from '../support/binding-fixture';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, setColumnLevel } from '../support/factories';
import { as } from '../support/http';

// CE-O6 slice 4: a related view with a step source (the state path of the row's runs for a status column).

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

const T = () => `/v1/tables/${fx.purchaseRequests.id}`;
const view = (over: Record<string, unknown> = {}) => ({ key: 'path', label: 'Status path', source: { kind: 'step', statusColumnId }, placements: ['tab'], ...over });
const save = (views: unknown) => as('alice').patch(T()).send({ settings: { relatedViews: views } });

describe('[rows] related views: step source', () => {
  test('save: a status column of this table with a workflow bound; no columns or filters; an unknown or non-status column is 422', async () => {
    expect((await save([view()])).status).toBe(200);
    for (const bad of [
      view({ source: { kind: 'step', statusColumnId: '00000000-0000-4000-8000-000000000000' } }),
      view({ columns: [statusColumnId] }),
      view({ filters: [{ column: 'status', op: 'is_empty' }] }),
    ]) expect([JSON.stringify(bad), (await save([bad])).status]).toEqual([JSON.stringify(bad), 422]);
    const other = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key <> 'status' and deleted_at is null and type <> 'status' limit 1`, [fx.purchaseRequests.id]))[0]!.id;
    expect((await save([view({ source: { kind: 'step', statusColumnId: other } })])).status).toBe(422);
    expect((await save([view()])).status).toBe(200);
  });

  test('resolves as the state path, paged through the port, with the view in the answer', async () => {
    await save([view()]);
    const list = await as('alice').get(`${T()}/related-views`);
    expect(list.body.views).toEqual([{ key: 'path', kind: 'step', label: 'Status path', placements: ['tab'], columns: [], groupBy: null, order: 'row_no' }]);
    const run = await as('alice').post(`${T()}/rows/${fx.prIds.south1}/runs/${statusColumnId}`).send({ input: {} });
    expect(run.status).toBe(201);
    const r = await as('alice').get(`${T()}/rows/${fx.prIds.south1}/related-views/path?history=all`);
    expect(r.status).toBe(200);
    expect(r.body.view.key).toBe('path');
    expect(r.body.groups[0].history[0]).toMatchObject({ type: 'step', toState: { key: expect.any(String) } });
    const spy = jest.spyOn(port, 'history').mockResolvedValueOnce({ items: [], nextCursor: 'n1' });
    const p = await as('alice').get(`${T()}/rows/${fx.prIds.south1}/related-views/path?history=all&limit=2`);
    expect(spy.mock.calls[0]![4]).toEqual({ limit: 2 });
    expect(p.body.groups[0].nextCursor).toBe('n1');
    expect((await as('alice').get(`${T()}/rows/${fx.prIds.south1}/related-views/path?groupValue=x`)).status).toBe(422);
    expect((await as('alice').get(`${T()}/rows/${fx.prIds.south1}/related-views/path?key=other`)).status).toBe(422);
  });

  test('the reader\'s access: a row out of scope is 404; a status column hidden from the reader hides the view from the list and the resolver, and the port is not asked', async () => {
    await save([view()]);
    expect((await as('erin').get(`${T()}/rows/${fx.prIds.north1}/related-views/path`)).status).toBe(404);
    expect((await as('carol').get(`${T()}/related-views`)).body.views.map((v: { key: string }) => v.key)).toEqual(['path']);
    await setColumnLevel(fx.ws, fx.purchaseRequests.id, 'status', 'viewer', 'hidden');
    const spy = jest.spyOn(port, 'history');
    expect((await as('carol').get(`${T()}/related-views`)).body).toEqual({ views: [] });
    expect((await as('carol').get(`${T()}/rows/${fx.prIds.south1}/related-views/path?history=all`)).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
    expect((await as('alice').get(`${T()}/related-views`)).body.views).toHaveLength(1);
  });
});
