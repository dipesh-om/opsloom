import { ErrorEnvelopeSchema, ReportRowsResultSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

// k_min read path (CE-L4 slice 3, docs/architecture/design/ce-l4-kmin.md): a reader whose role holds a hidden-measure override reads the
// aggregate over a hidden column with small groups blanked, and every doubt fails closed with 422 `hidden_column`.

const BUILT = (k: number): string => `select 'H1'::text as hub, 100::numeric as total, 9::bigint as __n, 9::bigint as __ns, false as __blank, ${k}::integer as __kb, 'total'::text as __km
  union all select 'H2', 7, 1, 1, true, ${k}, 'total'
  union all select 'H3', 20, 6, 6, false, ${k}, 'total'
  union all select 'H4', 55, 3, 3, false, ${k}, 'total'`; // H4: a stale flag (__blank false) at __ns 3, below k

describe('[reports] k_min: reading a hidden aggregate with small groups blanked', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let rep: string;
  const code = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body).code;
  const rows = (query = '', id = rep, user: 'alice' | 'carol' = 'carol') => as(user).get(`/v1/reports/${id}/rows${query}`);
  const putOverrides = (overrides: unknown[], id = rep) =>
    as('alice').put(`/v1/reports/${id}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view', 'export'] }], overrides });
  const definition = (extra: Record<string, unknown> = {}) => (col: (k: string) => string, tableId: string) => ({
    version: 1,
    source: { kind: 'table', tableId },
    joins: [],
    filters: [],
    dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }],
    measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }],
    ...extra,
  });
  /** One overridden report per (source, measure, role): clear the others before a test that reads `id`. */
  const only = (id: string) => adminSql(`delete from public.report_measure_overrides where workspace_id = $1 and report_id <> $2`, [fx.ws, id]);
  const make = (key: string, built = BUILT(5), extra: Record<string, unknown> = {}) => fx.makeReport(key, { select: built, unique: 'hub', definition: definition(extra) });

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { carol: 'member' });
    await grantPermissionRole(fx.ws, 'carol', 'viewer', ['export_data']);
    rep = await make('kmin_rep');
    await grantReport(fx.ws, rep, 'viewer', ['view', 'export']);
    await setColumnLevel(fx.ws, fx.tripsId, 'km', 'member', 'hidden');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('without an override the hidden measure is refused, as before', async () => {
    const r = await rows();
    expect([r.status, code(r)]).toEqual([422, 'hidden_column']);
  });

  test('with an override: small groups are blanked (every measure), the stale flag does not matter, the order never reveals a blank', async () => {
    expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }])).status).toBe(200);
    const r = await rows('?sort=total:desc');
    expect(r.status).toBe(200);
    const body = ReportRowsResultSchema.parse(r.body);
    const byHub = Object.fromEntries(body.rows.map((x, i) => [x.hub as string, { total: x.total, sup: body.suppressed![i] }]));
    expect(byHub.H1).toEqual({ total: 100, sup: [] });
    expect(byHub.H3).toEqual({ total: 20, sup: [] });
    expect(byHub.H2).toEqual({ total: null, sup: ['total'] }); // flagged by the build
    expect(byHub.H4).toEqual({ total: null, sup: ['total'] }); // __ns 3 < k, recomputed here although __blank is false
    expect(body.rows.map((x) => x.hub)).toEqual(['H1', 'H3', 'H2', 'H4']); // blanks last, ties on the dimension key
    expect(JSON.stringify(r.body)).not.toMatch(/__ns|__blank|__kb|"total":55/);
  });

  test('owner and admin are unaffected: nothing is blanked for them', async () => {
    const r = ReportRowsResultSchema.parse((await rows('?sort=total:desc', rep, 'alice')).body);
    expect(r.suppressed).toBeUndefined();
    expect(r.rows.map((x) => x.total)).toEqual([100, 55, 20, 7]);
  });

  test('locked view: groupBy, a dimension filter and a drill-down into a coarser cell are refused (k_min_fixed_view)', async () => {
    const cell = Buffer.from(JSON.stringify({})).toString('base64url'); // the cell of a total: every group
    const filters = encodeURIComponent(JSON.stringify([{ column: 'hub', op: 'eq', value: 'H1' }]));
    for (const q of ['?groupBy=', '?groupBy=hub,nope', `?cell=${cell}`, `?filters=${filters}`]) {
      const r = await rows(q);
      expect([q, r.status, code(r)]).toEqual([q, 422, 'k_min_fixed_view']);
    }
    expect((await rows('?limit=2')).status).toBe(200); // paging stays
  });

  const cellOf = (hub: string): string => Buffer.from(JSON.stringify({ hub })).toString('base64url');

  test('drill-down into one built group: a large group lists its row, a small one is 422 cell_too_small with no row (design note §5)', async () => {
    const big = await rows(`?cell=${cellOf('H1')}`);
    expect(big.status).toBe(200);
    expect(ReportRowsResultSchema.parse(big.body).rows.map((x) => [x.hub, x.total])).toEqual([['H1', 100]]);
    for (const hub of ['H2', 'H4']) { // H2 flagged by the build, H4 recomputed below k
      const r = await rows(`?cell=${cellOf(hub)}`);
      expect([hub, r.status, code(r)]).toEqual([hub, 422, 'cell_too_small']);
      expect(JSON.stringify(r.body)).not.toMatch(/"total":|55/);
    }
  });

  const refusals = async (): Promise<Array<Record<string, unknown>>> =>
    (await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'report.read_overridden' and target_id = $2 and data->>'refused' = 'true' order by created_at`, [fx.ws, rep])).map((x) => x.data);

  test('a refused drill into a blanked group is audited (counts only, no value), a served one is not a refusal', async () => {
    const before = (await refusals()).length;
    expect((await rows(`?cell=${cellOf('H1')}`)).status).toBe(200);
    expect((await refusals()).length).toBe(before);
    expect(code(await rows(`?cell=${cellOf('H2')}`))).toBe('cell_too_small');
    const after = await refusals();
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1]).toMatchObject({ reportId: rep, k: 5, rows: 0, blankedRows: 1, refused: true });
    expect(JSON.stringify(after)).not.toMatch(/"total"|\b7\b/);
  });

  test('export with a full-grain cell refuses a blanked group like /rows (422 cell_too_small, audited), and exports a large one', async () => {
    const get = (hub: string) => as('carol').get(`/v1/reports/${rep}/export?cell=${cellOf(hub)}`).buffer(true).parse((res, cb) => {
      let b = '';
      res.on('data', (d: Buffer) => (b += d.toString()));
      res.on('end', () => cb(null, b));
    });
    const before = (await refusals()).length;
    const big = await get('H1');
    expect(big.status).toBe(200);
    expect(String(big.body)).toContain('H1');
    for (const hub of ['H2', 'H4']) {
      const r = await as('carol').get(`/v1/reports/${rep}/export?cell=${cellOf(hub)}`);
      expect([hub, r.status, code(r)]).toEqual([hub, 422, 'cell_too_small']);
    }
    expect((await refusals()).length).toBe(before + 2);
  });

  test('the cursor carries a digest of the build, never the raw live_hash', async () => {
    const hash = 'rawlivehash-6f1d0c2b9e';
    const was = (await adminSql<{ live_hash: string }>(`select live_hash from public.reports where id = $1`, [rep]))[0]!.live_hash;
    await adminSql(`update public.reports set live_hash = $2 where id = $1`, [rep, hash]);
    let cursor: string;
    try {
      cursor = (await rows('?limit=2&sort=total:desc')).body.nextCursor as string;
    } finally {
      await adminSql(`update public.reports set live_hash = $2 where id = $1`, [rep, was]);
    }
    const decoded = Buffer.from(cursor, 'base64url').toString();
    expect(decoded).toContain('"b"');
    expect(decoded).not.toContain(hash);
  });

  test('a page cursor is pinned to the build: after a rebuild/refresh it is 422-class report_rebuilt, never a mix of two patterns', async () => {
    const first = await rows('?limit=2&sort=total:desc');
    const cursor = (first.body as { nextCursor: string | null }).nextCursor!;
    expect(cursor).toBeTruthy();
    expect((await rows(`?limit=2&sort=total:desc&after=${cursor}`)).status).toBe(200);
    await adminSql(`update public.reports set last_refresh_at = last_refresh_at + interval '1 second' where id = $1`, [rep]);
    const again = await rows(`?limit=2&sort=total:desc&after=${cursor}`);
    expect([again.status, code(again)]).toEqual([409, 'report_rebuilt']);
    // a cursor of a reader with no k is untouched: it carries no build id
    const own = await rows('?limit=2', rep, 'alice');
    expect(Buffer.from((own.body as { nextCursor: string }).nextCursor, 'base64url').toString()).not.toContain('"b"');
  });

  test('the ops viewer sends the saved pivot as groupBy: at the built grain it regroups nothing and reads the same blanked rows', async () => {
    const plain = ReportRowsResultSchema.parse((await rows('?sort=total:desc')).body);
    const r = await rows('?groupBy=hub&sort=total:desc');
    expect(r.status).toBe(200);
    expect(ReportRowsResultSchema.parse(r.body)).toEqual(plain);
  });

  test('a scoped reader with an override is still refused (403 report_scope_unsupported)', async () => {
    await setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: { '==': [{ var: 'row.hub' }, 'H1'] } });
    try {
      const r = await rows();
      expect([r.status, code(r)]).toEqual([403, 'report_scope_unsupported']);
    } finally {
      await setGrant(fx.ws, fx.tripsId, 'member', ['view', 'create', 'edit', 'delete']);
    }
  });

  test('a diff is closed to a k reader', async () => {
    const other = await fx.makeReport('kmin_other', {
      select: `select 'H1'::text as hub, 9::bigint as total`,
      unique: 'hub',
      definition: (col, tableId) => ({ version: 1, source: { kind: 'table', tableId }, joins: [], filters: [], dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }], measures: [{ key: 'total', label: 'Total', fn: 'count' }] }),
    });
    await grantReport(fx.ws, other, 'viewer', ['view']);
    const r = await as('carol').get(`/v1/reports/${rep}/diff?against=${other}&keys=hub`);
    expect([r.status, code(r)]).toEqual([422, 'k_min_fixed_view']);
  });

  test('a diff page cursor is pinned to both builds: a refresh of either report between pages is 409 report_rebuilt', async () => {
    const other = await fx.makeReport('kmin_other_owner', {
      select: `select 'H1'::text as hub, 9::numeric as total union all select 'H3', 1`,
      unique: 'hub',
      definition: definition(),
    });
    const q = `/v1/reports/${rep}/diff?against=${other}&keys=hub&show=all&limit=1`;
    const first = await as('alice').get(q);
    expect(first.status).toBe(200);
    const cursor = (first.body as { nextCursor: string }).nextCursor;
    expect((await as('alice').get(`${q}&after=${cursor}`)).status).toBe(200);
    await adminSql(`update public.reports set last_refresh_at = last_refresh_at + interval '1 second' where id = $1`, [other]);
    const again = await as('alice').get(`${q}&after=${cursor}`);
    expect([again.status, code(again)]).toEqual([409, 'report_rebuilt']);
  });

  test('export: blanked cells are empty, no-store, audited with counts only', async () => {
    const r = await as('carol').get(`/v1/reports/${rep}/export`).buffer(true).parse((res, cb) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (data += c));
      res.on('end', () => cb(null, data));
    });
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(String(r.body).trim().split(/\r?\n/).sort()).toEqual(['H1,100', 'H2,', 'H3,20', 'H4,', 'Hub,Total'].sort());
    const a = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.report' and target_id = $2 order by created_at desc limit 1`, [fx.ws, rep]);
    expect(a[0]!.data).toMatchObject({ rows: 4, k: 5, blankedRows: 2 });
    expect(JSON.stringify(a[0]!.data)).not.toContain('100');
  });

  test('a read is audited with the blanked count, no values', async () => {
    await rows();
    const a = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'report.read_overridden' and target_id = $2 order by created_at desc limit 1`, [fx.ws, rep]);
    expect(a[0]!.data).toMatchObject({ k: 5, rows: 4, blankedRows: 2 });
  });

  test('built k vs current k: an override or floor change since the build fails closed until a rebuild', async () => {
    // the floor rises to 8: the build was cut at 5
    await adminSql(`update public.workspaces set settings = jsonb_set(settings, '{reports,kMinFloor}', '8', true) where id = $1`, [fx.ws]);
    try {
      const r = await rows();
      expect([r.status, code(r)]).toEqual([422, 'hidden_column']);
      expect((r.body as { details?: { reason?: string } }).details?.reason).toBe('rebuild_required');
      expect((await rows('', rep, 'alice')).status).toBe(200); // the owner still reads everything
    } finally {
      await adminSql(`update public.workspaces set settings = settings #- '{reports,kMinFloor}' where id = $1`, [fx.ws]);
    }
    // an override raised to 9 (the owner may): the report-wide k is 9 now, the build says 5
    expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 9 }])).status).toBe(200);
    expect(code(await rows())).toBe('hidden_column');
    // rebuilt at 9: readable again, and groups of 6 (H3) now blank too
    await adminSql(`drop view "${fx.schema}"."r_kmin_rep__v"`);
    await adminSql(`drop materialized view "${fx.schema}"."r_kmin_rep"`);
    await adminSql(`create materialized view "${fx.schema}"."r_kmin_rep" as ${BUILT(9)}`);
    await adminSql(`create unique index "r_kmin_rep__u" on "${fx.schema}"."r_kmin_rep" (hub) nulls not distinct`);
    await adminSql(`create view "${fx.schema}"."r_kmin_rep__v" as select * from "${fx.schema}"."r_kmin_rep" where (select private.is_member('${fx.ws}'::uuid))`);
    await adminSql(`revoke all on "${fx.schema}"."r_kmin_rep", "${fx.schema}"."r_kmin_rep__v" from public, wb_app`);
    await adminSql(`grant select on "${fx.schema}"."r_kmin_rep__v" to wb_app`);
    await adminSql(`update public.reports set built_blank = '{"k":9,"keys":["total"]}'::jsonb where id = $1`, [rep]); // what the swap records with the view
    const ok = ReportRowsResultSchema.parse((await rows()).body);
    expect(ok.rows.filter((x, i) => ok.suppressed![i]!.length === 0).map((x) => x.hub)).toEqual(['H1']);
    expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }])).status).toBe(200);
    expect(code(await rows())).toBe('hidden_column'); // lowered back to 5: the build (9) is stale the other way
  });

  test('a build without the k_min columns (made before the override) fails closed', async () => {
    const bare = await make('kmin_bare', `select 'H1'::text as hub, 100::numeric as total`);
    await grantReport(fx.ws, bare, 'viewer', ['view']);
    await only(bare);
    expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }], bare)).status).toBe(200);
    const r = await rows('', bare);
    expect([r.status, code(r)]).toEqual([422, 'hidden_column']);
  });

  describe('re-validation of stored overrides against the definition actually read (design note 11.1)', () => {
    const set = async (id: string, def: Record<string, unknown>) => adminSql(`update public.reports set live_definition = $2::jsonb where id = $1`, [id, JSON.stringify(def)]);
    let id: string;
    let good: Record<string, unknown>;
    beforeAll(async () => {
      id = await make('kmin_reval');
      await grantReport(fx.ws, id, 'viewer', ['view']);
      await only(id);
      expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }], id)).status).toBe(200);
      good = (await adminSql<{ d: Record<string, unknown> }>(`select live_definition d from public.reports where id = $1`, [id]))[0]!.d;
    });
    afterEach(() => set(id, good));
    const refused = async () => expect(await rows('', id).then((r) => [r.status, code(r)])).toEqual([422, 'hidden_column']);
    const m = (over: Record<string, unknown>) => ({ ...good, measures: [{ ...(good.measures as Record<string, unknown>[])[0], ...over }] });

    test('the stored definition is readable (control)', async () => {
      expect((await rows('', id)).status).toBe(200);
    });
    test('measure gone', async () => {
      await set(id, { ...good, measures: [{ key: 'other', label: 'O', fn: 'sum', ref: (good.measures as { ref: string }[])[0]!.ref }] });
      await refused();
    });
    test('aggregate changed to a non-overridable one after the save', async () => {
      await set(id, m({ fn: 'max' }));
      await refused();
    });
    test('a dimension or filter that reads the hidden column is never covered', async () => {
      const km = (good.measures as { ref: string }[])[0]!.ref;
      await set(id, { ...good, dimensions: [{ key: 'hub', label: 'Hub', ref: km }] });
      await refused();
    });
    test('a measure where on a column the report groups by', async () => {
      const hub = (good.dimensions as { ref: string }[])[0]!.ref;
      await set(id, m({ where: [{ column: hub, op: 'is_not_empty' }] }));
      await refused();
    });
    test('a measure that also reads a masked column', async () => {
      const grade = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'grade'`, [fx.tripsId]))[0]!.id;
      await set(id, m({ where: [{ column: grade, op: 'is_not_empty' }] }));
      expect((await rows('', id)).status).toBe(200); // control: a plain filter column is fine
      await setColumnLevel(fx.ws, fx.tripsId, 'grade', 'member', 'masked');
      try {
        await refused();
      } finally {
        await setColumnLevel(fx.ws, fx.tripsId, 'grade', 'member', 'edit');
      }
    });
    test('a second overridden report on the same source for the same measure and role (both fail closed)', async () => {
      const twin = await make('kmin_twin');
      await grantReport(fx.ws, twin, 'viewer', ['view']);
      await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) select workspace_id, $2, measure_key, role_key, k_min, created_by from public.report_measure_overrides where report_id = $1`, [id, twin]);
      try {
        await refused();
      } finally {
        await adminSql(`delete from public.report_measure_overrides where report_id = $1`, [twin]);
      }
    });
    test('the PUT refuses a second overridden report on the same (source, measure, role)', async () => {
      const twin = await make('kmin_twin2');
      const r = await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }], twin);
      expect([r.status, code(r)]).toEqual([422, 'validation_failed']);
      expect(JSON.stringify(r.body)).toContain('override_source_conflict');
    });
    test('a report with another measure key over the same column conflicts too (PUT and read): 182 minus 175 must not recover a blank', async () => {
      const keyed = await fx.makeReport('kmin_keyed', {
        select: `select 182::numeric as km_all, 19::bigint as __n, 19::bigint as __ns, false as __blank, 5::integer as __kb, 'km_all'::text as __km`,
        unique: 'km_all',
        definition: (col, tableId) => ({ version: 1, source: { kind: 'table', tableId }, joins: [], filters: [], dimensions: [], measures: [{ key: 'km_all', label: 'All', fn: 'sum', ref: col('km') }] }),
      });
      await grantReport(fx.ws, keyed, 'viewer', ['view']);
      const put = await putOverrides([{ measureKey: 'km_all', roleKey: 'viewer', kMin: 5 }], keyed);
      expect([put.status, code(put)]).toEqual([422, 'validation_failed']);
      expect(JSON.stringify(put.body)).toContain('override_source_conflict');
      await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) select workspace_id, $2, 'km_all', role_key, k_min, created_by from public.report_measure_overrides where report_id = $1 limit 1`, [id, keyed]);
      try {
        await refused();
        expect([(await rows('', keyed)).status, code(await rows('', keyed))]).toEqual([422, 'hidden_column']);
      } finally {
        await adminSql(`delete from public.report_measure_overrides where report_id = $1`, [keyed]);
      }
      expect((await rows('', id)).status).toBe(200);
    });
    test('a reader holding two roles: report A (viewer override, grouped) and report B (manager override, no dimensions) both fail closed for them', async () => {
      await grantPermissionRole(fx.ws, 'carol', 'manager2', []);
      const solo = await fx.makeReport('kmin_solo', {
        select: `select 182::numeric as km_all, 19::bigint as __n, 19::bigint as __ns, false as __blank, 5::integer as __kb, 'km_all'::text as __km`,
        unique: 'km_all',
        definition: (col, tableId) => ({ version: 1, source: { kind: 'table', tableId }, joins: [], filters: [], dimensions: [], measures: [{ key: 'km_all', label: 'All', fn: 'sum', ref: col('km') }] }),
      });
      await grantReport(fx.ws, solo, 'manager2', ['view']);
      await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) select workspace_id, $2, 'km_all', 'manager2', k_min, created_by from public.report_measure_overrides where report_id = $1 limit 1`, [id, solo]);
      try {
        await refused(); // A, once the second role's report exists
        const b = await rows('', solo);
        expect([b.status, code(b)]).toEqual([422, 'hidden_column']);
      } finally {
        await adminSql(`delete from public.report_measure_overrides where report_id = $1`, [solo]);
      }
      expect((await rows('', id)).status).toBe(200);
    });
    test('a join target counts: a report on another table reading the hidden column through a join conflicts on the PUT', async () => {
      const ops = await makeTable(fx.ws, 'alice', 'ops', [colReq('text', { key: 'x' })]);
      const joined = await fx.makeReport('kmin_joined', {
        select: `select 1::numeric as km_j, 1::bigint as __n, 1::bigint as __ns, false as __blank, 5::integer as __kb, 'km_j'::text as __km`,
        unique: 'km_j',
        definition: (col, tableId) => ({
          version: 1, source: { kind: 'table', tableId: ops.id }, filters: [], dimensions: [],
          joins: [{ as: 't', tableId, from: 'source', linkColumnId: col('hub') }],
          measures: [{ key: 'km_j', label: 'Km', fn: 'sum', ref: `t.${col('km')}` }],
        }),
      });
      const put = await putOverrides([{ measureKey: 'km_j', roleKey: 'viewer', kMin: 5 }], joined);
      expect([put.status, code(put)]).toEqual([422, 'validation_failed']);
      expect(JSON.stringify(put.body)).toContain('override_source_conflict');
    });
    test('an override with k = null blanks nothing', async () => {
      expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: null }], id)).status).toBe(200); // alice is the owner
      const r = ReportRowsResultSchema.parse((await rows('', id)).body);
      expect(r.suppressed).toBeUndefined();
      expect(r.rows.find((x) => x.hub === 'H2')!.total).toBe(7);
    });
  });

  test('a saved pivot coarser than the build is refused for a k reader', async () => {
    const coarse = await fx.makeReport('kmin_coarse', {
      select: `select 'H1'::text as hub, 'A'::text as grade, 100::numeric as total, 9::bigint as __n, 9::bigint as __ns, false as __blank, 5::integer as __kb, 'total'::text as __km`,
      unique: 'hub, grade',
      definition: (col, tableId) => ({
        version: 1, source: { kind: 'table', tableId }, joins: [], filters: [],
        dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }, { key: 'grade', label: 'Grade', ref: col('grade') }],
        measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }],
        display: { groupBy: ['hub'] },
      }),
    });
    await grantReport(fx.ws, coarse, 'viewer', ['view']);
    await only(coarse);
    expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }], coarse)).status).toBe(200);
    const r = await rows('', coarse);
    expect([r.status, code(r)]).toEqual([422, 'k_min_fixed_view']);
  });

  test('an override added for another measure at the SAME k is stale too: __km differs, the read fails closed until a rebuild', async () => {
    const two = await fx.makeReport('kmin_two', {
      select: `select 'H1'::text as hub, 100::numeric as total, 50::numeric as total2, 9::bigint as __n, 9::bigint as __ns, false as __blank, 5::integer as __kb, 'total'::text as __km`,
      unique: 'hub',
      definition: (col, tableId) => ({
        version: 1, source: { kind: 'table', tableId }, joins: [], filters: [],
        dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub') }],
        measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }, { key: 'total2', label: 'Total 2', fn: 'sum', ref: col('km'), where: [{ column: col('grade'), op: 'is_not_empty' }] }],
      }),
    });
    await grantReport(fx.ws, two, 'viewer', ['view']);
    await only(two);
    expect((await putOverrides([{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }, { measureKey: 'total2', roleKey: 'viewer', kMin: 5 }], two)).status).toBe(200);
    // the view says it counted only `total`'s contributors, the override set is {total, total2}: same k, stale
    const r = await rows('', two);
    expect([r.status, code(r)]).toEqual([422, 'hidden_column']);
    expect((r.body as { details?: { reason?: string } }).details?.reason).toBe('rebuild_required');
  });
});
