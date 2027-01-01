import { ErrorEnvelopeSchema, ReportDTOSchema, ReportRowsResultSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { grantReport } from '../support/report-fixture';

// k_min end to end (CE-L4): the REAL compiler builds the view with the blanking an override asks for, and a reader whose role
// holds the override then reads the aggregate over a column they cannot see, small groups blanked. Nothing is faked.

jest.setTimeout(120_000);

describe('[reports] k_min: a real build, then a real read', () => {
  let t: TestApp;
  let ws: string;
  let id: string;
  const code = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body).code;
  const rows = (query = '') => as('carol').get(`/v1/reports/${id}/rows${query}`);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reports}', '{"enabled":true}'::jsonb) where id = $1`, [ws]);
    const trips = await makeTable(ws, 'alice', 'trips', [colReq('text', { key: 'hub' }), colReq('number', { key: 'km' })]);
    // H1: 6 rows (km 10 each), H2: 2 rows (km 7 each), H3: 5 rows (km 3 each)
    for (const [hub, n, km] of [['H1', 6, 10], ['H2', 2, 7], ['H3', 5, 3]] as const) {
      for (let i = 0; i < n; i++) expect((await as('alice').post(`/v1/tables/${trips.id}/rows`).send({ values: { hub, km } })).status).toBe(201);
    }
    await setColumnLevel(ws, trips.id, 'km', 'member', 'hidden');
    const made = await as('alice').post(`/v1/workspaces/${ws}/reports`).send({
      key: 'kmin_e2e',
      name: 'kmin e2e',
      definition: { version: 1, source: { kind: 'table', table: 'trips' }, joins: [], filters: [], dimensions: [{ key: 'hub', label: 'Hub', ref: 'hub' }], measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: 'km' }] },
    });
    expect(made.status).toBe(201);
    id = ReportDTOSchema.parse(made.body).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const build = async (): Promise<void> => {
    expect((await as('alice').post(`/v1/reports/${id}/build`).send()).status).toBe(202);
    await drainQueue('wb_maintenance');
    expect((await adminSql<{ status: string }>(`select status from public.reports where id = $1`, [id]))[0]!.status).toBe('ready');
  };

  test('without an override the hidden measure is refused; with one and a rebuild the reader gets the aggregate with small groups blanked', async () => {
    await build();
    await grantPermissionRole(ws, 'carol', 'viewer', []);
    await grantReport(ws, id, 'viewer', ['view']);
    expect([(await rows()).status, code(await rows())]).toEqual([422, 'hidden_column']);

    const put = await as('alice').put(`/v1/reports/${id}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view'] }], overrides: [{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }] });
    expect(put.status).toBe(200);

    // the override queued a build (the old view has no k_min columns): until it runs the reader fails closed
    const before = await rows();
    expect([before.status, code(before)]).toEqual([422, 'hidden_column']);
    await drainQueue('wb_maintenance');
    const meta = (await adminSql<{ built_blank: { k: number; keys: string[] } | null }>(`select built_blank from public.reports where id = $1`, [id]))[0]!;
    expect(meta.built_blank).toEqual({ k: 5, keys: ['total'] });

    const r = await rows('?sort=total:desc');
    expect(r.status).toBe(200);
    const body = ReportRowsResultSchema.parse(r.body);
    const byHub = Object.fromEntries(body.rows.map((x, i) => [x.hub as string, { total: x.total, sup: body.suppressed![i] }]));
    expect(byHub).toEqual({ H1: { total: 60, sup: [] }, H3: { total: 15, sup: [] }, H2: { total: null, sup: ['total'] } });
    // the hidden values must not appear in what the reader gets back (a bare "14" would also match ids and timestamps in the envelope)
    expect(JSON.stringify(r.body)).not.toMatch(/__ns|__blank|__kb/);
    expect(JSON.stringify({ rows: body.rows, suppressed: body.suppressed })).not.toMatch(/\b14\b/);

    // owner is unaffected
    const own = ReportRowsResultSchema.parse((await as('alice').get(`/v1/reports/${id}/rows?sort=total:desc`)).body);
    expect(own.rows.map((x) => x.total)).toEqual([60, 15, 14]);
  });

  test('removing the last override leaves a build that still carries the blanking: rebuildRequired until a rebuild clears it', async () => {
    const flag = async (): Promise<[boolean | undefined, boolean | undefined]> => {
      const one = (await as('alice').get(`/v1/reports/${id}`)).body as { rebuildRequired?: boolean };
      const list = ((await as('alice').get(`/v1/workspaces/${ws}/reports`)).body as { id: string; rebuildRequired?: boolean }[]).find((x) => x.id === id);
      return [one.rebuildRequired, list?.rebuildRequired];
    };
    expect(await flag()).toEqual([false, false]); // built with the override in force
    const put = await as('alice').put(`/v1/reports/${id}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view'] }], overrides: [] });
    expect(put.status).toBe(200);
    const r = await rows();
    expect([r.status, code(r)]).toEqual([422, 'hidden_column']);
    expect(await flag()).toEqual([true, true]);
    await drainQueue('wb_maintenance'); // no override queues no build: the owner rebuilds
    await build();
    expect(await flag()).toEqual([false, false]);
    expect((await adminSql<{ b: unknown }>(`select built_blank b from public.reports where id = $1`, [id]))[0]!.b).toBeNull();
  });
});
