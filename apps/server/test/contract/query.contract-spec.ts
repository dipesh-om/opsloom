import { ErrorEnvelopeSchema, FacetResultSchema, ListRowsResultSchema, SearchHitDTOSchema } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';

describe('[query] contracts', () => {
  let t: TestApp;
  let fx: QueryFixture;
  beforeAll(async () => {
    t = await createTestApp();
    fx = await makeQueryFixture();
    await seedQueryRows(fx);
  }, 60_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('GET rows matches ListRowsResult', async () => {
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`);
    expect(r.status).toBe(200);
    const parsed = ListRowsResultSchema.parse(r.body);
    expect(parsed.rows).toHaveLength(5);
    const paged = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`).query({ limit: '2' });
    expect(ListRowsResultSchema.parse(paged.body).nextCursor).not.toBeNull();
  });

  test('GET rows errors match the error envelope', async () => {
    const bad = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`).query({ limit: '501' });
    expect(bad.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(bad.body).code).toBe('validation_failed');
    const forbidden = await as('carol').get(`/v1/tables/${fx.itemsId}/rows`).query({ viewAs: 'role:member' });
    expect(forbidden.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(forbidden.body).code).toBe('missing_permission');
  });
  test('GET facets and group-counts match FacetResult', async () => {
    for (const kind of ['facets', 'group-counts']) {
      const r = await as('alice').get(`/v1/tables/${fx.itemsId}/${kind}/${fx.columns['stage']!.id}`);
      expect(r.status).toBe(200);
      const parsed = FacetResultSchema.parse(r.body);
      expect(parsed.partial).toBe(false);
      expect(parsed.values.length).toBeGreaterThan(0);
    }
  });

  test('GET facets errors match the error envelope', async () => {
    const number = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${fx.columns['amount']!.id}`);
    expect(number.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(number.body).code).toBe('invalid_filter');
    const limit = await as('alice').get(`/v1/tables/${fx.itemsId}/group-counts/${fx.columns['stage']!.id}`).query({ limit: '1001' });
    expect(limit.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(limit.body).code).toBe('validation_failed');
  });

  test('GET export is text/csv with an attachment name and the ID + labels header line', async () => {
    const r = await as('alice')
      .get(`/v1/tables/${fx.itemsId}/export`)
      .buffer(true)
      .parse((res, cb) => {
        let d = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (d += c));
        res.on('end', () => cb(null, d));
      });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="[A-Za-z0-9_-]+-\d{8}\.csv"$/);
    const text = r.body as string;
    expect(text.startsWith('ID,Name,Notes,Email,')).toBe(true); // no BOM
    expect(text.split('\r\n')[0]).toBe('ID,Name,Notes,Email,Site,Phone,Amount,Price,Due,At,Done,Stage,Tags,Owner,Vendor,Doc,approval');
    expect(text.split('\r\n')).toHaveLength(7); // header + 5 rows + trailing CRLF
  });

  test('GET export errors match the error envelope', async () => {
    const forbidden = await as('carol').get(`/v1/tables/${fx.itemsId}/export`);
    expect(forbidden.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(forbidden.body)).toMatchObject({ code: 'missing_permission', details: { permission: 't:export' } });
    const bad = await as('alice').get(`/v1/tables/${fx.itemsId}/export`).query({ viewAs: 'role:member' });
    expect(ErrorEnvelopeSchema.parse(bad.body).code).toBe('validation_failed');
  });
  test('GET workspaces/:ws/search matches SearchHitDTO[]', async () => {
    const r = await as('alice').get(`/v1/workspaces/${fx.ws}/search`).query({ q: 'acme' });
    expect(r.status).toBe(200);
    const hits = z.array(SearchHitDTOSchema).parse(r.body);
    expect(hits.length).toBeGreaterThan(0);
  });

  test('GET search errors match the error envelope', async () => {
    const short = await as('alice').get(`/v1/workspaces/${fx.ws}/search`).query({ q: 'ap' });
    expect(short.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(short.body).code).toBe('invalid_filter');
    const limit = await as('alice').get(`/v1/workspaces/${fx.ws}/search`).query({ q: 'apple', limit: '51' });
    expect(limit.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(limit.body).code).toBe('validation_failed');
    const foreign = await as('zed').get(`/v1/workspaces/${fx.ws}/search`).query({ q: 'apple' });
    expect(ErrorEnvelopeSchema.parse(foreign.body).code).toBe('not_found');
  });
});
