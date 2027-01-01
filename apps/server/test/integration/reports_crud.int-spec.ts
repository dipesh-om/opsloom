import { ErrorEnvelopeSchema, REPORT_LIMITS, ReportDTOSchema, ReportDefinitionSaveDTOSchema, ReportSummaryDTOSchema, type ReportDefinition } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const enable = (ws: string, on = true) =>
  adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reports}', $2::jsonb) where id = $1`, [ws, JSON.stringify({ enabled: on })]);

const def = (over: Partial<ReportDefinition> = {}): ReportDefinition => ({
  version: 1,
  source: { kind: 'table', table: 'vehicles' },
  joins: [{ as: 'h', from: 'source', link: 'hub' }],
  filters: [],
  dimensions: [{ key: 'hub_name', label: 'Hub', ref: 'h.name' }],
  measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'odometer' }],
  ...over,
});

describe('[reports] CRUD and definition resolution', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let vehicles: { id: string; columns: { id: string; key: string }[] };
  let hubs: { id: string };
  const post = (user: 'alice' | 'bob' | 'carol' | 'dave', body: object, w = ws) => as(user).post(`/v1/workspaces/${w}/reports`).send(body);
  const create = async (key: string, d: ReportDefinition = def()) => {
    const r = await post('bob', { key, name: key, definition: d });
    expect(r.status).toBe(201);
    return ReportDTOSchema.parse(r.body);
  };
  const err = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'reports_mgr', ['manage_reports']);
    other = (await makeWorkspace('dave')).id;
    await enable(ws);
    await enable(other);
    hubs = await makeTable(ws, 'alice', 'hubs', [colReq('text', { key: 'name' })]);
    vehicles = await makeTable(ws, 'alice', 'vehicles', [colReq('number', { key: 'odometer' }), colReq('text', { key: 'notes_txt' }), colReq('link', { key: 'hub', linkTableId: hubs.id })]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  afterEach(() => adminSql(`delete from public.reports where workspace_id = any($1::uuid[])`, [[ws, other]]));

  test('create returns a draft in key form; storage holds ids and the tables read', async () => {
    const r = await create('fleet_km');
    expect(r).toMatchObject({ key: 'fleet_km', status: 'draft', lockVersion: 0, liveHash: null, draftDiffers: false, schedule: null, lastRefreshAt: null, refreshOnChange: false, debounceSeconds: 300, lastRefresh: null, problems: [] });
    expect(r.definition).toEqual(def());
    const [row] = await adminSql<{ definition: { source: { tableId: string }; dimensions: { ref: string }[] }; source_table_ids: string[]; live_definition: unknown; created_by: string }>(
      `select definition, source_table_ids, live_definition, created_by from public.reports where id = $1`,
      [r.id],
    );
    expect(row.definition.source.tableId).toBe(vehicles.id);
    const nameId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'name'`, [hubs.id]))[0].id;
    expect(row.definition.dimensions[0].ref).toBe(`h.${nameId}`);
    expect(row.source_table_ids).toEqual([vehicles.id, hubs.id]);
    expect(row.live_definition).toBeNull();
    const audit = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'report.create' and target_id = $2`, [ws, r.id]);
    expect(audit[0].n).toBe('1');
  });

  test('permission: manage_reports on every route but the list; a plain member gets 403, a stranger 404', async () => {
    const r = await create('perm_one');
    for (const [method, path, body] of [
      ['post', `/v1/workspaces/${ws}/reports`, { key: 'x_x', name: 'x', definition: def() }],
      ['get', `/v1/reports/${r.id}`, undefined],
      ['put', `/v1/reports/${r.id}/definition`, { definition: def(), lockVersion: 0 }],
      ['delete', `/v1/reports/${r.id}`, undefined],
    ] as const) {
      const res = await as('carol')[method](path).send(body as object);
      expect([method, path, res.status]).toEqual([method, path, 403]);
      expect(err(res)).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_reports' } });
    }
    expect((await as('dave').get(`/v1/reports/${r.id}`)).status).toBe(404);
    expect((await as('dave').get(`/v1/workspaces/${ws}/reports`)).status).toBe(404);
    // the list is open to a member, and holds only what that member may read (none here: carol has no grant)
    const list = await as('carol').get(`/v1/workspaces/${ws}/reports`);
    expect([list.status, list.body]).toEqual([200, []]);
    expect((await as('alice').get(`/v1/reports/${r.id}`)).status).toBe(200); // the owner holds every permission
  });

  test('duplicate key 409, invalid key 422, bad body 422', async () => {
    await create('dup_key');
    expect(err(await post('bob', { key: 'dup_key', name: 'again', definition: def() })).code).toBe('duplicate_key');
    expect((await post('bob', { key: 'dup_key', name: 'again', definition: def() })).status).toBe(409);
    for (const key of ['Bad', '1abc', 'a__b', 'x', 'a'.repeat(41)]) {
      const r = await post('bob', { key, name: 'k', definition: def() });
      expect([key, r.status, err(r).code]).toEqual([key, 422, 'invalid_key']);
    }
    expect(err(await post('bob', { key: 'ok_key', name: 'k', definition: { ...def(), measures: [] } })).code).toBe('validation_failed');
  });

  test('definition problems: unknown table and column, a type that does not fit, hop depth, all 422 invalid_definition', async () => {
    const problems = async (d: ReportDefinition) => {
      const r = await post('bob', { key: 'bad_def', name: 'x', definition: d });
      expect(r.status).toBe(422);
      const e = err(r);
      expect(e.code).toBe('invalid_definition');
      return (e.details as { problems: { path: string; code: string }[] }).problems.map((p) => `${p.path}:${p.code}`);
    };
    expect(await problems(def({ source: { kind: 'table', table: 'nope' }, joins: [], dimensions: [], measures: [{ key: 'n', label: 'N', fn: 'count' }] }))).toEqual(['source.table:unknown_table']);
    expect(await problems(def({ dimensions: [{ key: 'a', label: 'A', ref: 'h.zip' }] }))).toEqual(['dimensions.0.ref:unknown_column']);
    expect(await problems(def({ measures: [{ key: 'm', label: 'M', fn: 'sum', ref: 'notes_txt' }] }))).toEqual(['measures.0.ref:type_not_allowed']);
    expect(await problems(def({ joins: [{ as: 'h', from: 'source', link: 'odometer' }] }))).toContain('joins.0.link:not_a_link');
    // vehicles -> hubs is one hop; a 4-hop chain needs 4 link tables, so the server rule is covered by definition.spec (the zod bound is 5 joins)
  });

  test('a table the designer cannot view is 422 invalid_definition; the owner can still use it', async () => {
    const secret = await makeTable(ws, 'alice', 'secret_t', [colReq('number', { key: 'n' })], { memberActions: null });
    await setGrant(ws, secret.id, 'member', []);
    await setGrant(ws, secret.id, 'reports_mgr', []);
    const d = def({ source: { kind: 'table', table: 'secret_t' }, joins: [], dimensions: [], measures: [{ key: 'tot', label: 'T', fn: 'sum', ref: 'n' }] });
    const r = await post('bob', { key: 'secret_rep', name: 's', definition: d });
    expect(r.status).toBe(422);
    expect(err(r).code).toBe('invalid_definition');
    expect(JSON.stringify(err(r).details)).toContain('table_not_viewable');
    const own = await post('alice', { key: 'secret_rep', name: 's', definition: d });
    expect(own.status).toBe(201);
    // M3: bob manages reports but cannot view the table, so the report is not his to see: 404 on get and put, absent from the list
    const rid = ReportDTOSchema.parse(own.body).id;
    expect((await as('bob').get(`/v1/reports/${rid}`)).status).toBe(404);
    expect((await as('bob').put(`/v1/reports/${rid}/definition`).send({ definition: d, lockVersion: 0 })).status).toBe(404);
    expect((await as('bob').get(`/v1/workspaces/${ws}/reports`)).body).toEqual([]);
    expect((await as('alice').get(`/v1/reports/${rid}`)).status).toBe(200);
  });

  test('a column the designer cannot see is 422 hidden_column, in a ref, a filter and a join link; the owner can use it', async () => {
    const t2 = await makeTable(ws, 'alice', 'hid_t', [colReq('number', { key: 'n' }), colReq('text', { key: 's' })]);
    await setColumnLevel(ws, t2.id, 's', 'member', 'hidden');
    await setColumnLevel(ws, t2.id, 's', 'reports_mgr', 'hidden');
    const d = (over: Partial<ReportDefinition>): ReportDefinition => ({ version: 1, source: { kind: 'table', table: 'hid_t' }, joins: [], filters: [], dimensions: [], measures: [{ key: 'n', label: 'N', fn: 'count' }], ...over });
    const hiddenRef = d({ dimensions: [{ key: 'a', label: 'A', ref: 's' }] });
    const r = await post('bob', { key: 'hid_rep', name: 'h', definition: hiddenRef });
    expect(r.status).toBe(422);
    expect(JSON.stringify(err(r).details)).toContain('hidden_column');
    const f = await post('bob', { key: 'hid_rep', name: 'h', definition: d({ filters: [{ column: 's', op: 'contains', value: 'x' }] }) });
    expect(JSON.stringify(err(f).details)).toContain('hidden_column');
    expect((await post('bob', { key: 'hid_rep', name: 'h', definition: d({ dimensions: [{ key: 'a', label: 'A', ref: 'n' }] }) })).status).toBe(201);
    expect((await post('alice', { key: 'hid_rep2', name: 'h', definition: hiddenRef })).status).toBe(201);
  });

  test('an archived table is not a join target (unknown_table)', async () => {
    const [h] = await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'hubs'`, [ws]);
    await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [h.id]);
    try {
      const r = await post('bob', { key: 'arch_rep', name: 'a', definition: def() });
      expect(r.status).toBe(422);
      expect(JSON.stringify(err(r).details)).toContain('unknown_table');
    } finally {
      await adminSql(`update public.data_tables set archived_at = null where id = $1`, [h.id]);
    }
  });

  test('GET: key form, and 404 for a report of another workspace or a deleted one', async () => {
    const r = await create('get_one');
    const g = await as('bob').get(`/v1/reports/${r.id}`);
    expect(g.status).toBe(200);
    expect(ReportDTOSchema.parse(g.body).definition).toEqual(def());
    expect((await as('bob').get(`/v1/reports/00000000-0000-7000-8000-000000000000`)).status).toBe(404);
    expect((await as('bob').get(`/v1/reports/not-a-uuid`)).status).toBe(404);
  });

  test('tenant isolation: a report of workspace B is invisible and untouchable from A, and never listed', async () => {
    await makeTable(other, 'dave', 'vehicles', [colReq('number', { key: 'odometer' })]);
    const rb = await post('dave', { key: 'only_b', name: 'B', definition: def({ joins: [], dimensions: [], measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'odometer' }] }) }, other);
    expect(rb.status).toBe(201);
    const idB = ReportDTOSchema.parse(rb.body).id;
    expect((await as('alice').get(`/v1/reports/${idB}`)).status).toBe(404);
    expect((await as('alice').put(`/v1/reports/${idB}/definition`).send({ definition: def(), lockVersion: 0 })).status).toBe(404);
    expect((await as('alice').delete(`/v1/reports/${idB}`)).status).toBe(404);
    expect(z.array(ReportSummaryDTOSchema).parse((await as('alice').get(`/v1/workspaces/${ws}/reports`)).body).map((x) => x.key)).not.toContain('only_b');
    // the same key is free in another workspace
    await create('only_b');
  });

  test('flag off: get, put and delete are 404 (list and create stay open); on again, they work', async () => {
    const r = await create('flagged');
    await enable(ws, false);
    try {
      expect((await as('bob').get(`/v1/reports/${r.id}`)).status).toBe(404);
      expect((await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: def(), lockVersion: 0 })).status).toBe(404);
      expect((await as('bob').delete(`/v1/reports/${r.id}`)).status).toBe(404);
      expect((await as('bob').get(`/v1/workspaces/${ws}/reports`)).status).toBe(200);
      expect((await post('bob', { key: 'while_off', name: 'x', definition: def() })).status).toBe(201);
    } finally {
      await enable(ws, true);
    }
    expect((await as('bob').get(`/v1/reports/${r.id}`)).status).toBe(200);
    await adminSql(`update public.workspaces set settings = settings - 'reports' where id = $1`, [ws]);
    expect((await as('bob').get(`/v1/reports/${r.id}`)).status).toBe(404); // an absent flag is off
    await enable(ws, true);
  });

  test('list: summaries, q and status filters, newest-independent order by name', async () => {
    await create('zeta_rep');
    await create('alpha_rep');
    const all = z.array(ReportSummaryDTOSchema).parse((await as('bob').get(`/v1/workspaces/${ws}/reports`)).body);
    expect(all.map((x) => x.key)).toEqual(['alpha_rep', 'zeta_rep']);
    expect(all[0]).toMatchObject({ source: 'vehicles', status: 'draft', lastRefreshAt: null, nextRefreshAt: null, rows: null });
    expect((await as('bob').get(`/v1/workspaces/${ws}/reports?q=zet`)).body).toHaveLength(1);
    expect((await as('bob').get(`/v1/workspaces/${ws}/reports?q=%25`)).body).toHaveLength(0); // LIKE wildcards are literals
    expect((await as('bob').get(`/v1/workspaces/${ws}/reports?status=ready`)).body).toHaveLength(0);
    expect((await as('bob').get(`/v1/workspaces/${ws}/reports?status=nope`)).status).toBe(422);
  });

  test('PUT: lockVersion optimistic concurrency, 409 conflict when stale', async () => {
    const r = await create('locked');
    const d2 = def({ measures: [{ key: 'km', label: 'Kilometres', fn: 'sum', ref: 'odometer' }, { key: 'n', label: 'N', fn: 'count' }] });
    const first = await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: d2, lockVersion: 0 });
    expect(first.status).toBe(200);
    const saved = ReportDefinitionSaveDTOSchema.parse(first.body);
    expect(saved.report.lockVersion).toBe(1);
    expect(saved.report.definition).toEqual(d2);
    expect(saved.problems).toEqual([]);
    const stale = await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: def(), lockVersion: 0 });
    expect(stale.status).toBe(409);
    expect(err(stale)).toMatchObject({ code: 'conflict', details: { lockVersion: 1 } });
    expect(ReportDTOSchema.parse((await as('bob').get(`/v1/reports/${r.id}`)).body).definition).toEqual(d2); // the stale write changed nothing
    expect((await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: def(), lockVersion: 1 })).status).toBe(200);
    // two writers of the same version: exactly one wins
    const both = await Promise.all([2, 2].map((v) => as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: d2, lockVersion: v })));
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: def(), lockVersion: -1 })).status).toBe(422);
  });

  test('PUT with a definition that does not resolve is 422 and changes nothing', async () => {
    const r = await create('put_bad');
    const bad = await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: def({ dimensions: [{ key: 'a', label: 'A', ref: 'nope' }] }), lockVersion: 0 });
    expect(bad.status).toBe(422);
    expect(err(bad).code).toBe('invalid_definition');
    expect(ReportDTOSchema.parse((await as('bob').get(`/v1/reports/${r.id}`)).body).lockVersion).toBe(0);
  });

  test('GET: lastRefreshAt is the same instant as lastRefresh.at once a refresh is recorded', async () => {
    const r = await create('refreshed_one');
    await adminSql(`update public.reports set last_refresh_at = '2026-10-04T09:30:00.250Z', last_refresh_rows = 7, last_refresh_ms = 120 where id = $1`, [r.id]);
    const g = ReportDTOSchema.parse((await as('bob').get(`/v1/reports/${r.id}`)).body);
    expect(g.lastRefresh).toEqual({ at: '2026-10-04T09:30:00.250Z', rows: 7, ms: 120 });
    expect(g.lastRefreshAt).toBe(g.lastRefresh?.at);
  });

  test('PUT never changes status; draftDiffers is computed on read from live_hash and ignores labels and display', async () => {
    const r = await create('stale_one');
    const [{ definition }] = await adminSql<{ definition: unknown }>(`select definition from public.reports where id = $1`, [r.id]);
    expect(r.draftDiffers).toBe(false);
    // what a build (Task 23) records: live_definition = the id form, live_hash = its hash, status ready
    const { definitionHash } = await import('../../src/modules/reports/definition');
    const hash = definitionHash(definition as never);
    await adminSql(`update public.reports set live_definition = $2::jsonb, live_hash = $3, status = 'ready' where id = $1`, [r.id, JSON.stringify(definition), hash]);
    expect(ReportDTOSchema.parse((await as('bob').get(`/v1/reports/${r.id}`)).body).draftDiffers).toBe(false);
    const relabelled = def({ dimensions: [{ key: 'hub_name', label: 'Renamed', ref: 'h.name' }], display: { chart: 'bar' } });
    const l = ReportDefinitionSaveDTOSchema.parse((await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: relabelled, lockVersion: 0 })).body);
    expect(l.report.draftDiffers).toBe(false);
    const changed = def({ measures: [{ key: 'n', label: 'N', fn: 'count' }] });
    const a = ReportDefinitionSaveDTOSchema.parse((await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: changed, lockVersion: 1 })).body);
    expect(a.report.status).toBe('ready');
    expect(a.report.draftDiffers).toBe(true);
    expect(a.report.liveHash).toBe(hash);
    const b = ReportDefinitionSaveDTOSchema.parse((await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: def(), lockVersion: 2 })).body);
    expect(b.report.status).toBe('ready');
    expect(b.report.draftDiffers).toBe(false);
    const [row] = await adminSql<{ live_definition: unknown }>(`select live_definition from public.reports where id = $1`, [r.id]);
    expect(row.live_definition).toEqual(definition); // PUT never touches what was built
  });

  test('a draft whose column was deleted reads back with a problem, not a 500; PUT then refuses the old key', async () => {
    const scratch = await makeTable(ws, 'alice', 'scratch', [colReq('text', { key: 'gone' })]);
    const r = await create('deleted_col', { version: 1, source: { kind: 'table', table: 'scratch' }, joins: [], filters: [], dimensions: [{ key: 'g', label: 'G', ref: 'gone' }], measures: [{ key: 'n', label: 'N', fn: 'count' }] });
    const gone = scratch.columns.find((c) => c.key === 'gone');
    expect(gone).toBeDefined();
    expect((await as('alice').delete(`/v1/columns/${gone!.id}`)).status).toBeLessThan(300);
    const g = await as('bob').get(`/v1/reports/${r.id}`);
    expect(g.status).toBe(200);
    const body = ReportDTOSchema.parse(g.body);
    expect(body.problems?.map((p) => `${p.path}:${p.code}`)).toEqual(['dimensions.0.ref:unknown_column']);
    expect(body.definition.dimensions[0]).toMatchObject({ ref: expect.stringMatching(/^missing_/) });
    const put = await as('bob').put(`/v1/reports/${r.id}/definition`).send({ definition: body.definition, lockVersion: body.lockVersion });
    expect(put.status).toBe(422);
    const list = await as('bob').get(`/v1/workspaces/${ws}/reports`);
    expect(list.status).toBe(200);
  });

  test('delete: soft delete (204), audited, the key is free again, the row stays', async () => {
    const r = await create('to_delete');
    expect((await as('bob').delete(`/v1/reports/${r.id}`)).status).toBe(204);
    expect((await as('bob').get(`/v1/reports/${r.id}`)).status).toBe(404);
    expect((await as('bob').delete(`/v1/reports/${r.id}`)).status).toBe(404);
    const [row] = await adminSql<{ deleted_at: string | null; next_refresh_at: string | null }>(`select deleted_at, next_refresh_at from public.reports where id = $1`, [r.id]);
    expect(row.deleted_at).not.toBeNull();
    expect(row.next_refresh_at).toBeNull();
    expect((await adminSql<{ n: string }>(`select count(*) n from public.audit_log where target_id = $1 and action = 'report.delete'`, [r.id]))[0].n).toBe('1');
    await create('to_delete'); // the unique key is partial on deleted_at is null
    expect(z.array(ReportSummaryDTOSchema).parse((await as('bob').get(`/v1/workspaces/${ws}/reports`)).body)).toHaveLength(1);
  });

  test('quota: the 51st report is refused with quota_exceeded; deleted reports do not count', async () => {
    await adminSql(
      `insert into public.reports (workspace_id, key, name, definition) select $1, 'q_' || g, 'q' || g, '{}'::jsonb from generate_series(1, $2::int) g`,
      [ws, REPORT_LIMITS.maxReportsPerWorkspace],
    );
    const over = await post('bob', { key: 'one_too_many', name: 'x', definition: def() });
    expect(over.status).toBe(429);
    expect(err(over)).toMatchObject({ code: 'quota_exceeded', details: { limit: 50 } });
    await adminSql(`update public.reports set deleted_at = now() where workspace_id = $1 and key = 'q_1'`, [ws]);
    expect((await post('bob', { key: 'one_too_many', name: 'x', definition: def() })).status).toBe(201);
    expect((await post('dave', { key: 'other_ws_ok', name: 'x', definition: def({ source: { kind: 'table', table: 'zz' } }) }, other)).status).toBe(422); // another workspace counts on its own (this one fails on its table, not the quota)
  });

  test('workspace teardown deletes the reports and everything under them', async () => {
    const w = (await makeWorkspace('dave')).id;
    await enable(w);
    await makeTable(w, 'dave', 'vehicles', [colReq('number', { key: 'odometer' })]);
    const rep = await post('dave', { key: 'gone', name: 'g', definition: def({ joins: [], dimensions: [], measures: [{ key: 'km', label: 'K', fn: 'sum', ref: 'odometer' }] }) }, w);
    expect(rep.status).toBe(201);
    const id = ReportDTOSchema.parse(rep.body).id;
    await adminSql(`insert into public.report_access (workspace_id, report_id, role_key, actions) values ($1, $2, 'member', '{view}')`, [w, id]);
    await adminSql(`insert into public.report_refreshes (workspace_id, report_id, trigger) values ($1, $2, 'build')`, [w, id]);
    await adminSql(`delete from public.workspaces where id = $1`, [w]);
    for (const tbl of ['reports', 'report_access', 'report_refreshes', 'report_measure_overrides']) {
      expect((await adminSql<{ n: string }>(`select count(*) n from public.${tbl} where workspace_id = $1`, [w]))[0].n).toBe('0');
    }
  });
});
