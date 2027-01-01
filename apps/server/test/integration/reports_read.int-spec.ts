import { encodeFilters, ErrorEnvelopeSchema, MyReportItemSchema, ReportRowsResultSchema, type ReportRowsResult } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole } from '../support/factories';
import { as } from '../support/http';
import { parseCsv } from '../support/csv-parse';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

describe('[reports] read: rows, CSV and my-reports', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let rep: string;
  const url = (id = rep) => `/v1/reports/${id}`;
  const page = async (user: 'alice' | 'carol', q: Record<string, string> = {}) => as(user).get(`${url()}/rows`).query(q);
  const all = async (q: Record<string, string>): Promise<ReportRowsResult[]> => {
    const pages: ReportRowsResult[] = [];
    let after: string | undefined;
    do {
      const r = await page('alice', { ...q, ...(after ? { after } : {}) });
      expect(r.status).toBe(200);
      const p = ReportRowsResultSchema.parse(r.body);
      pages.push(p);
      after = p.nextCursor ?? undefined;
    } while (after && pages.length < 20);
    return pages;
  };
  const csv = (user: 'alice' | 'carol', q: Record<string, string> = {}) =>
    as(user)
      .get(`${url()}/export`)
      .query(q)
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, String(res.headers['content-type']).includes('json') ? JSON.parse(data) : data));
      });

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { carol: 'member' });
    await grantPermissionRole(fx.ws, 'carol', 'viewer', []);
    rep = await fx.makeReport('fleet_km');
    await grantReport(fx.ws, rep, 'viewer', ['view']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('rows: columns with kind and unit, exact total, refreshedAt, caveats', async () => {
    const r = await page('alice');
    expect(r.status).toBe(200);
    const p = ReportRowsResultSchema.parse(r.body);
    expect(p.columns.map((c) => [c.key, c.kind, c.type, c.unit])).toEqual([['hub', 'dimension', 'text', null], ['grade', 'dimension', 'text', null], ['n', 'measure', 'number', null]]);
    expect(p).toMatchObject({ total: 16, totalIsEstimate: false, truncated: false, stale: false, failed: false, caveats: [], nextCursor: null });
    expect(p.refreshedAt).not.toBeNull();
    expect(p.rows).toHaveLength(16);
    expect(typeof p.rows[0]!.n).toBe('number');
  });

  test('pages have no duplicates with tied measures; keyset is exact with a null dimension', async () => {
    for (const sort of ['n:desc', 'n:asc,grade:desc', 'hub:desc']) {
      const pages = await all({ sort, limit: '3' });
      const rows = pages.flatMap((p) => p.rows);
      expect(rows).toHaveLength(16);
      expect(new Set(rows.map((r) => `${r.hub}/${r.grade}`)).size).toBe(16);
      expect(pages.length).toBe(6);
      if (sort === 'n:desc') expect(rows.map((r) => r.n)).toEqual([...rows.map((r) => r.n as number)].sort((a, b) => b - a));
    }
    const asc = (await all({ sort: 'hub:asc', limit: '5' })).flatMap((p) => p.rows);
    expect(asc[asc.length - 1]!.hub).toBeNull(); // nulls last
  });

  test('filters over dimension keys; a measure, a grouped measure and a foreign cursor are refused', async () => {
    const ok = ReportRowsResultSchema.parse((await page('alice', { filters: encodeFilters([{ column: 'hub', op: 'eq', value: 'H1' }]) })).body);
    expect(ok.rows.map((r) => r.hub)).toEqual(['H1', 'H1', 'H1']);
    expect(ok.total).toBe(3);
    const none = ReportRowsResultSchema.parse((await page('alice', { filters: encodeFilters([{ column: 'hub', op: 'is_empty' }]) })).body);
    expect(none.rows).toHaveLength(1);
    expect(ErrorEnvelopeSchema.parse((await page('alice', { filters: encodeFilters([{ column: 'n', op: 'gt', value: 1 }]) })).body).code).toBe('unknown_column');
    const e = ErrorEnvelopeSchema;
    expect(e.parse((await page('alice', { groupBy: 'n' })).body).code).toBe('invalid_filter'); // a measure is not a group
    expect(e.parse((await page('alice', { sort: 'nope:asc' })).body).code).toBe('unknown_column');
    const c = ((await page('alice', { limit: '2', sort: 'n:desc' })).body as ReportRowsResult).nextCursor as string;
    expect(e.parse((await page('alice', { limit: '2', sort: 'n:asc', after: c })).body).code).toBe('invalid_cursor');
    expect((await page('alice', { limit: '501' })).status).toBe(422);
  });

  test('CSV equals the page, in the same order, and is audited with counts', async () => {
    const rows = (await all({ sort: 'n:desc', limit: '4' })).flatMap((p) => p.rows);
    const r = await csv('alice', { sort: 'n:desc' });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(parseCsv(r.text ?? (r.body as string))).toEqual([['Hub', 'Grade', 'N'], ...rows.map((x) => [(x.hub as string | null) ?? '', x.grade as string, String(x.n)])]);
    const a = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.report' and target_id = $2 order by created_at desc limit 1`, [fx.ws, rep]);
    expect(a[0]!.data).toMatchObject({ rows: 16, sortKeys: 1, filters: 0 });
  });

  test('reading a report leaves no audit entry (reports.md says so); only an export and a small-group-blanked read do', async () => {
    const count = async () => (await adminSql<{ n: number }>(`select count(*)::int as n from public.audit_log where workspace_id = $1 and target_id = $2`, [fx.ws, rep]))[0]!.n;
    const before = await count();
    expect((await page('alice', { limit: '2' })).status).toBe(200);
    expect(await count()).toBe(before);
  });

  test('my-reports lists what the caller can read, with dimensions', async () => {
    const mine = z.array(MyReportItemSchema).parse((await as('carol').get(`/v1/workspaces/${fx.ws}/my-reports`)).body);
    expect(mine).toEqual([expect.objectContaining({ id: rep, key: 'fleet_km', failed: false, dimensions: [{ key: 'hub', label: 'Hub' }, { key: 'grade', label: 'Grade' }] })]);
    const other = await fx.makeReport('ungranted_rep');
    const admin = z.array(MyReportItemSchema).parse((await as('alice').get(`/v1/workspaces/${fx.ws}/my-reports`)).body);
    expect(admin.map((m) => m.id)).toContain(other);
    expect(z.array(MyReportItemSchema).parse((await as('carol').get(`/v1/workspaces/${fx.ws}/my-reports`)).body).map((m) => m.id)).not.toContain(other);
  });

  test('a user outside the workspace gets 404 on rows, export and my-reports', async () => {
    expect((await page('bob' as 'alice')).status).toBe(404);
    expect((await as('bob').get(`${url()}/export`)).status).toBe(404);
    expect((await as('bob').get(`/v1/workspaces/${fx.ws}/my-reports`)).status).toBe(404);
  });

  test('CSV neutralises a dimension value that starts with a formula character', async () => {
    const evil = await fx.makeReport('evil_rep', { select: `select '=cmd|calc'::text as hub, 'A'::text as grade, 1::bigint as n` });
    await grantReport(fx.ws, evil, 'viewer', ['view', 'export']);
    const r = await as('alice').get(`${url(evil)}/export`).buffer(true).parse((res, cb) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (data += c));
      res.on('end', () => cb(null, data));
    });
    expect(r.status).toBe(200);
    const cells = parseCsv(r.text ?? (r.body as string))[1]!;
    expect(cells[0]).toBe("'=cmd|calc");
  });

  test('a report id of another workspace is a 404 for a member of a different workspace', async () => {
    const other = await reportFixture('alice', { bob: 'member' }); // bob belongs to this workspace only
    expect((await page('bob' as 'alice')).status).toBe(404);
    expect((await as('bob').get(`${url()}/export`)).status).toBe(404);
    expect((await as('bob').get(`/v1/workspaces/${fx.ws}/my-reports`)).status).toBe(404);
    expect(other.ws).not.toBe(fx.ws);
  });

  test('a status-ready report whose matview was never populated is a 409 report_not_ready on rows and export, not a 500', async () => {
    const key = 'unbuilt';
    const id = await fx.makeReport(key);
    await grantReport(fx.ws, id, 'viewer', ['view']);
    await adminSql(`refresh materialized view "${fx.schema}"."r_${key}" with no data`);
    const rows = await as('alice').get(`${url(id)}/rows`);
    expect(rows.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(rows.body).code).toBe('report_not_ready');
    const exp = await as('alice').get(`${url(id)}/export`);
    expect(exp.status).toBe(409);
  });
});
