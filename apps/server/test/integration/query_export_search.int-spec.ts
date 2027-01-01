import { encodeFilters, type AccessLevel } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { ROW_ACCESS } from '../../src/common/access/row-access.port';
import type { Pool } from 'pg';
import { DbService, PG_POOL } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { PlatformError } from '../../src/common/errors';
import { globalSearch } from '../../src/modules/rows/query/global-search';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { relOf } from '../support/physical';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { parseCsv } from '../support/csv-parse';
import { dropCreatedWorkspaces } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { makeQueryFixture, resetQueryRateBuckets, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED, type SeedUser } from '../support/tokens';
import { QUERY_RATE_LIMITS } from '../../src/modules/rows/query/rate-limits';

// track-b-query.md Task 11 (CSV export) and Task 12 (global search).
// ROW_ACCESS is FakeRowAccess delegating to K's AccessService; `fake.grant` layers actions / column levels / row
// predicates on top for carol and dave (alice is the owner and has everything).

const fake = new FakeRowAccess();
let t: TestApp;
let fx: QueryFixture;
let exportKey: string; // items table key (file name)

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
  exportKey = (await adminSql<{ key: string }>(`select key from public.data_tables where id = $1`, [fx.itemsId]))[0]!.key;
}, 60_000);

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

beforeEach(async () => {
  fake.reset();
  await resetQueryRateBuckets(); // this suite exports dozens of times; the 429 itself is covered by query_decorators
});

const ctx = (user: SeedUser): TenantContext => ({
  workspaceId: fx.ws,
  actor: { kind: 'user', userId: SEED.users[user], roles: user === 'alice' ? ['owner'] : ['member'], attributes: {} },
  requestId: 'req-query-export',
});
const url = (id = fx.itemsId) => `/v1/tables/${id}/export`;
/** supertest buffers text/csv only when told to; `.buffer(true).parse` keeps the raw string in `r.text`. */
const get = (user: SeedUser, query: Record<string, string> = {}, id = fx.itemsId) =>
  as(user)
    .get(url(id))
    .query(query)
    .buffer(true)
    .parse((res, cb) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (data += c));
      res.on('end', () => cb(null, String(res.headers['content-type']).includes('json') ? JSON.parse(data) : data));
    });
const body = (r: { body: unknown; text: string }): string => (typeof r.body === 'string' ? r.body : r.text);
const table = (r: { body: unknown; text: string }): string[][] => parseCsv(body(r));

async function grantAs(user: SeedUser, p: { actions?: ('view' | 'export')[]; columns?: Record<string, AccessLevel>; export?: { sql: string; params: unknown[] } | null; view?: { sql: string; params: unknown[] } | null }) {
  const base = await fake.effectiveAccess(ctx(user), fx.itemsId);
  fake.grant(user, fx.itemsId, {
    actions: p.actions ?? ['view', 'export'],
    columns: { ...base.columns, ...(p.columns ?? {}) },
    rowPredicate: { ...(p.view !== undefined ? { view: p.view } : {}), ...(p.export !== undefined ? { export: p.export } : {}) },
  });
}
const phys = async (key: string) => (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [fx.itemsId, key]))[0]!.physical_name;
const ownerIs = async (user: SeedUser) => ({ sql: `"r"."${await phys('owner')}" = $1`, params: [SEED.users[user]] });

describe('[query] export', () => {
  test('exports filtered rows with visible columns and a BOM-free UTF-8 header', async () => {
    const r = await get('alice', { filters: encodeFilters([{ column: 'stage', op: 'in', value: ['a'] }]) });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.headers['content-type']).toMatch(/charset=utf-8/i);
    const text = body(r);
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
    const lines = text.trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]!.startsWith('ID,Name,')).toBe(true);
    const rows = table(r);
    expect(rows.slice(1).map((x) => x[1]).sort()).toEqual(['Apple pie', 'apple']);
  });

  test('header is ID plus visible column labels in position order; cells use the descriptors', async () => {
    const rows = table(await get('alice', { filters: encodeFilters([{ column: 'name', op: 'eq', value: 'apple' }]) }));
    expect(rows[0]).toEqual(['ID', 'Name', 'Notes', 'Email', 'Site', 'Phone', 'Amount', 'Price', 'Due', 'At', 'Done', 'Stage', 'Tags', 'Owner', 'Vendor', 'Doc', 'approval']);
    const row = Object.fromEntries(rows[0]!.map((h, i) => [h, rows[1]![i]!]));
    expect(row.ID).toMatch(/-0001$|-000\d$/);
    expect(row).toMatchObject({
      Name: 'apple',
      Amount: '10',
      Price: '9.99',
      Due: '2026-09-21',
      At: '2026-09-26T20:00:00.000Z',
      Done: 'true',
      Stage: 'a',
      Tags: 'x; y',
      Vendor: 'V1 Acme', // link → target title
      Doc: 'invoice.pdf', // file → names
      approval: 'draft',
    });
    // member → the profile's full name (else email), never the raw uuid
    const [carol] = await adminSql<{ n: string }>(`select coalesce(nullif(full_name, ''), email) as n from public.profiles where id = $1`, [SEED.users.carol]);
    expect(row.Owner).toBe(carol!.n);
    expect(row.Owner).not.toBe(SEED.users.carol);
  });

  test('empty cells: null checkbox and empty multi_select are empty strings', async () => {
    const rows = table(await get('alice', { filters: encodeFilters([{ column: 'name', op: 'eq', value: 'banana' }]) }));
    const row = Object.fromEntries(rows[0]!.map((h, i) => [h, rows[1]![i]!]));
    expect(row).toMatchObject({ Name: 'banana', Notes: 'yellow', Done: '', Tags: '', Amount: '', Vendor: '' });
  });

  test('sort and search apply', async () => {
    const sorted = table(await get('alice', { sort: 'name:asc', filters: encodeFilters([{ column: 'name', op: 'in', value: ['apple', 'grape', 'banana'] }]) }));
    expect(sorted.slice(1).map((x) => x[1])).toEqual(['apple', 'banana', 'grape']);
    const searched = table(await get('alice', { search: 'dessert' }));
    expect(searched.slice(1).map((x) => x[1])).toEqual(['Apple pie']);
  });

  test('the content-disposition file name is <table key>-<YYYYMMDD>.csv, from the key only', async () => {
    const r = await get('alice');
    const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    expect(r.headers['content-disposition']).toBe(`attachment; filename="${exportKey}-${today}.csv"`);
  });

  test('limit and after are ignored: the whole result is exported', async () => {
    const rows = table(await get('alice', { limit: '1' }));
    expect(rows).toHaveLength(6);
  });

  test('archived rows are not exported', async () => {
    await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set archived_at = now() where id = $1`, [fx.rowIds['apple']]);
    try {
      expect(table(await get('alice')).slice(1).map((x) => x[1])).not.toContain('apple');
    } finally {
      await adminSql(`update ${await relOf(adminSql, fx.itemsId)} set archived_at = null where id = $1`, [fx.rowIds['apple']]);
    }
  });

  test('bad params are refused before any byte: hidden/unknown column, malformed filters', async () => {
    const r = await get('alice', { filters: encodeFilters([{ column: 'nope', op: 'is_empty' }]) });
    expect(r.status).toBe(422);
    expect(r.headers['content-type']).toMatch(/json/);
  });

  test('viewAs is not supported for export (422)', async () => {
    const r = await get('alice', { viewAs: 'role:member' });
    expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
  });

  test('a saved view supplies filters and sort', async () => {
    const created = await as('alice')
      .post(`/v1/tables/${fx.itemsId}/views`)
      .send({ name: 'export view', scope: 'personal', filters: [{ column: 'stage', op: 'in', value: ['b'] }], sort: null, search: null, columns: [] });
    expect(created.status).toBe(201);
    const rows = table(await get('alice', { view: created.body.id }));
    expect(rows.slice(1).map((x) => x[1])).toEqual(['grape']);
  });

  describe('formula injection and CSV escaping', () => {
    const rel = () => relOf(adminSql, fx.itemsId);
    const seeded: string[] = [];
    afterAll(async () => {
      if (seeded.length) await adminSql(`delete from ${await rel()} where id = any($1::uuid[])`, [seeded]);
    });
    async function insert(name: string, amount: number | null, notes: string | null = null): Promise<void> {
      const [row] = await adminSql<{ id: string }>(`insert into ${await rel()} (${await phys('name')}, ${await phys('amount')}, ${await phys('notes')}) values ($1, $2, $3) returning id`, [name, amount, notes]);
      seeded.push(row!.id);
    }

    test('text cells starting with = + - @ TAB CR are prefixed with an apostrophe; number -5 is not', async () => {
      await insert('=1+1', -5);
      await insert('+cmd', 2);
      await insert('-2+3', null);
      await insert('@SUM(A1)', null);
      await insert('\tTab', null);
      await insert('\rCR', null);
      await insert('fine -x', null, '=HYPERLINK("http://evil","click")');
      const rows = table(await get('alice', { sort: 'row_no:asc', filters: encodeFilters([{ column: 'row_no', op: 'gt', value: 5 }]) }));
      const [header, ...data] = rows;
      const n = header!.indexOf('Name');
      const a = header!.indexOf('Amount');
      const notes = header!.indexOf('Notes');
      expect(data.map((x) => x[n])).toEqual(["'=1+1", "'+cmd", "'-2+3", "'@SUM(A1)", "'\tTab", "'\rCR", 'fine -x']);
      expect(data[0]![a]).toBe('-5'); // a real number: untouched
      expect(data[6]![notes]).toBe(`'=HYPERLINK("http://evil","click")`);
    });

    test('CRLF, quotes, commas and newlines round trip', async () => {
      const nasty = 'a,"b"\r\nc\nd,';
      await insert(nasty, 1, 'line1\nline2, "q"');
      const rows = table(await get('alice', { sort: 'row_no:desc', filters: encodeFilters([{ column: 'name', op: 'eq', value: nasty }]) }));
      expect(rows).toHaveLength(2);
      expect(rows[1]![rows[0]!.indexOf('Name')]).toBe(nasty);
      expect(rows[1]![rows[0]!.indexOf('Notes')]).toBe('line1\nline2, "q"');
    });

    test('a column label that looks like a formula is guarded in the header', async () => {
      await adminSql(`update public.data_columns set label = '=Label' where table_id = $1 and key = 'phone'`, [fx.itemsId]);
      try {
        // the catalog may cache the meta briefly; a fresh request reads it again
        const rows = table(await get('alice', { filters: encodeFilters([{ column: 'name', op: 'eq', value: 'apple' }]) }));
        expect(rows[0]).toContain("'=Label");
      } finally {
        await adminSql(`update public.data_columns set label = 'Phone' where table_id = $1 and key = 'phone'`, [fx.itemsId]);
      }
    });

    test('a record prefix that looks like a formula cannot be stored, so the ID column never needs the guard', async () => {
      // data_tables_record_prefix_check (0001_init.sql) allows 1 to 6 characters, A-Z first, then A-Z or 0-9
      for (const bad of ['=cmd|x', '+1', '@x', '-x']) {
        await expect(adminSql(`update public.data_tables set record_prefix = $2 where id = $1`, [fx.itemsId, bad])).rejects.toThrow(/data_tables_record_prefix_check/);
      }
    });
  });

  test("relative-date filters use the workspace time zone by default: 01:00 IST is already 'today' in Kolkata", async () => {
    const svc = t.app.get(QueryService);
    svc.withTuning({ clock: () => new Date('2026-09-26T19:30:00Z') });
    await adminSql(`update public.workspaces set settings = settings || '{"timezone": "Asia/Kolkata"}'::jsonb where id = $1`, [fx.ws]);
    try {
      const filters = encodeFilters([{ column: 'at', op: 'eq', value: { relative: 'today' } }]);
      expect(table(await get('alice', { filters })).slice(1).map((x) => x[1]).sort()).toEqual(['apple', 'grape']);
      expect(table(await get('alice', { filters, tz: 'UTC' })).slice(1).map((x) => x[1])).toEqual(['apple']);
    } finally {
      await adminSql(`update public.workspaces set settings = settings - 'timezone' where id = $1`, [fx.ws]);
      svc.withTuning({ clock: () => new Date() });
    }
  });

});

describe('[access] export', () => {
  test('needs the export action: a view-only user gets 403 t:export', async () => {
    await grantAs('carol', { actions: ['view'] });
    const r = await get('carol');
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 't:export' } });
  });

  test('export without view is refused too: an export-only user gets 404 (the table is unviewable for them)', async () => {
    await grantAs('carol', { actions: ['export'] });
    const r = await get('carol');
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ code: 'not_found' });
  });

  test('a user with neither view nor export gets 404, not a 403 that would confirm the table exists', async () => {
    await grantAs('carol', { actions: [] });
    const r = await get('carol');
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ code: 'not_found' });
  });

  test('with view and export, a member exports; hidden columns are absent from header and cells', async () => {
    await grantAs('carol', { columns: { notes: 'hidden' } });
    const r = await get('carol');
    expect(r.status).toBe(200);
    const text = body(r);
    expect(text).not.toContain('Notes');
    expect(text).not.toContain('dessert');
    expect(text).not.toContain('red fruit');
    expect(table(r)[0]).not.toContain('Notes');
    expect(table(r)[0]).toContain('Name');
  });

  test('a filter or sort on a hidden column is 422 hidden_column', async () => {
    await grantAs('carol', { columns: { notes: 'hidden' } });
    const f = await get('carol', { filters: encodeFilters([{ column: 'notes', op: 'is_empty' }]) });
    expect([f.status, f.body.code]).toEqual([422, 'hidden_column']);
  });

  test('search does not match a hidden column in the export either', async () => {
    await grantAs('carol', { columns: { notes: 'hidden' } });
    expect(table(await get('carol', { search: 'dessert' }))).toHaveLength(1); // header only
  });

  test('the export row predicate differs from the view predicate and is the one applied', async () => {
    await grantAs('carol', { view: null, export: await ownerIs('carol') });
    const listed = await as('carol').get(`/v1/tables/${fx.itemsId}/rows`);
    expect(listed.body.rows).toHaveLength(5); // view is unrestricted
    expect(table(await get('carol')).slice(1).map((x) => x[1]).sort()).toEqual(['Apple pie', 'apple']); // export is narrower
  });

  test('the view scope still applies to the export (export AND view; plan Task 11 Step 3)', async () => {
    await grantAs('carol', { view: await ownerIs('dave'), export: null });
    expect(table(await get('carol')).slice(1).map((x) => x[1]).sort()).toEqual(['', 'grape']);
  });

  test('a table of another workspace is 404 (zed is not a member)', async () => {
    expect((await get('zed')).status).toBe(404);
  });

  test('[security] positive control: the owner exports the same table zed is refused', async () => {
    const own = await get('alice');
    expect(own.status).toBe(200);
    expect(table(own)).toHaveLength(6);
    const other = await get('zed');
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toContain('apple');
  });

  test('an unknown table id is 404', async () => {
    expect((await get('alice', {}, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  test('[security] a member cell holding a user outside this workspace exports the uuid, never that user\'s profile name or email', async () => {
    // bob shares acme with alice (so profile RLS would show alice his profile) but is not in the fixture workspace
    const rel = await relOf(adminSql, fx.itemsId);
    const owner = await phys('owner');
    await adminSql(`update ${rel} set ${owner} = $1 where id = $2`, [SEED.users.bob, fx.rowIds['banana']]);
    try {
      const [bob] = await adminSql<{ full_name: string | null; email: string }>(`select full_name, email from public.profiles where id = $1`, [SEED.users.bob]);
      const r = await get('alice', { filters: encodeFilters([{ column: 'name', op: 'eq', value: 'banana' }]) });
      const rows = table(r);
      expect(rows[1]![rows[0]!.indexOf('Owner')]).toBe(SEED.users.bob);
      expect(body(r)).not.toContain(bob!.email);
      expect(bob!.full_name).toBeTruthy();
      expect(body(r)).not.toContain(bob!.full_name);
    } finally {
      await adminSql(`update ${rel} set ${owner} = null where id = $1`, [fx.rowIds['banana']]);
    }
  });

  test('link titles follow the target column permissions: title column hidden on vendors → the id is exported', async () => {
    const base = await fake.effectiveAccess(ctx('carol'), fx.itemsId);
    fake.grant('carol', fx.itemsId, { ...base, actions: ['view', 'export'] });
    const vendorsBase = await fake.effectiveAccess(ctx('carol'), fx.vendorsId);
    fake.grant('carol', fx.vendorsId, { ...vendorsBase, actions: ['view'], columns: { ...vendorsBase.columns, name: 'hidden' } });
    const r = await get('carol', { filters: encodeFilters([{ column: 'name', op: 'eq', value: 'apple' }]) });
    const rows = table(r);
    expect(rows[1]![rows[0]!.indexOf('Vendor')]).toBe(fx.vendorRows.V1);
    expect(body(r)).not.toContain('V1 Acme');
  });

  test('link titles follow the target permissions: no view on vendors → title null → the id is exported', async () => {
    const base = await fake.effectiveAccess(ctx('carol'), fx.itemsId);
    fake.grant('carol', fx.itemsId, { ...base, actions: ['view', 'export'] });
    const vendorsBase = await fake.effectiveAccess(ctx('carol'), fx.vendorsId);
    fake.grant('carol', fx.vendorsId, { ...vendorsBase, actions: [] });
    const rows = table(await get('carol', { filters: encodeFilters([{ column: 'name', op: 'eq', value: 'apple' }]) }));
    const vendor = rows[1]![rows[0]!.indexOf('Vendor')];
    expect(vendor).toBe(fx.vendorRows.V1);
  });
});

describe('[query] export batching, timeouts and audit', () => {
  const svc = (tuning: Parameters<QueryService['withTuning']>[0] = {}) =>
    new QueryService(t.app.get(DbService), t.app.get(ROW_ACCESS), t.app.get(AccessService)).withTuning(tuning);
  const drain = async (r: { chunks: AsyncIterable<string> }): Promise<string> => {
    let s = '';
    for await (const c of r.chunks) s += c;
    return s;
  };

  test('a batch size smaller than the table gives the same file as one big batch', async () => {
    const small = await drain(await svc().exportCsv(ctx('alice'), fx.itemsId, { sort: 'name:asc' }, { batchSize: 2 }));
    const big = await drain(await svc().exportCsv(ctx('alice'), fx.itemsId, { sort: 'name:asc' }, { batchSize: 500 }));
    expect(small).toBe(big);
    expect(parseCsv(small)).toHaveLength(6);
  });

  test('sorting by a nullable column pages across the null boundary in batches', async () => {
    const small = parseCsv(await drain(await svc().exportCsv(ctx('alice'), fx.itemsId, { sort: 'amount:asc' }, { batchSize: 2 })));
    const big = parseCsv(await drain(await svc().exportCsv(ctx('alice'), fx.itemsId, { sort: 'amount:asc' }, { batchSize: 500 })));
    expect(small).toEqual(big);
    expect(small.slice(1).map((x) => x[small[0]!.indexOf('Amount')])).toEqual(['10', '20', '20', '30', '']); // nulls last
  });

  test('[query] export follows the compound order and the audit counts the sort keys', async () => {
    const requestId = `req-export-compound-${Date.now()}`;
    const lines = async (batchSize: number) => parseCsv(await drain(await svc().exportCsv({ ...ctx('alice'), requestId }, fx.itemsId, { sort: 'amount:desc,name:asc' }, { batchSize })));
    const small = await lines(2);
    expect(small).toEqual(await lines(500));
    const amountAt = small[0]!.indexOf('Amount');
    const nameAt = small[0]!.indexOf('Name');
    const rows = small.slice(1);
    const num = (r: string[]) => (r[amountAt] === '' ? Infinity : -Number(r[amountAt]));
    // amount desc (nulls last), then name asc inside a tie
    expect(rows.map(num)).toEqual([...rows.map(num)].sort((a, b) => a - b));
    for (let i = 1; i < rows.length; i++) if (rows[i]![amountAt] === rows[i - 1]![amountAt]) expect(rows[i - 1]![nameAt]! <= rows[i]![nameAt]!).toBe(true);
    const audit = await adminSql<{ data: { sortKeys: number } }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.table' and request_id = $2`, [fx.ws, requestId]);
    expect(audit.map((x) => x.data.sortKeys)).toEqual([2, 2]);
  });

  test('a statement timeout before the first byte is an error response, not a truncated file', async () => {
    const q = svc({ statementTimeoutMs: 1, forceSlowList: true });
    await expect(q.exportCsv(ctx('alice'), fx.itemsId, {})).rejects.toMatchObject({ code: 'statement_timeout' });
  });

  test('a failure after the first batch surfaces as an error from the stream (the controller aborts the transfer)', async () => {
    const q = svc();
    const r = await q.exportCsv(ctx('alice'), fx.itemsId, { sort: 'name:asc' }, { batchSize: 2 });
    const it = r.chunks[Symbol.asyncIterator]();
    await it.next(); // header + first batch is out
    const spy = jest.spyOn(t.app.get(DbService), 'withTenant').mockRejectedValueOnce(new Error('boom'));
    try {
      await expect(it.next()).rejects.toThrow('boom');
    } finally {
      spy.mockRestore();
    }
  });

  test('rows inserted between batches never duplicate or drop the rows already paged', async () => {
    const rel = await relOf(adminSql, fx.itemsId);
    const name = await phys('name');
    const r = await svc().exportCsv(ctx('alice'), fx.itemsId, { sort: 'row_no:asc' }, { batchSize: 2 });
    const it = r.chunks[Symbol.asyncIterator]();
    let text = (await it.next()).value as string;
    const [a] = await adminSql<{ id: string }>(`insert into ${rel} (${name}) values ('concurrent 1') returning id`);
    text += (await it.next()).value as string;
    const [b] = await adminSql<{ id: string }>(`insert into ${rel} (${name}) values ('concurrent 2') returning id`);
    try {
      for (let c = await it.next(); !c.done; c = await it.next()) text += c.value;
      const rows = parseCsv(text).slice(1);
      const ids = rows.map((x) => x[0]);
      expect(new Set(ids).size).toBe(ids.length);
      const names = rows.map((x) => x[1]);
      for (const n of ['apple', 'Apple pie', 'banana', 'grape']) expect(names).toContain(n);
      // new rows sort after the cursor (row_no asc), so they are appended, each once
      expect(names.slice(-2)).toEqual(['concurrent 1', 'concurrent 2']);
    } finally {
      await adminSql(`delete from ${rel} where id = any($1::uuid[])`, [[a!.id, b!.id]]);
    }
  });

  test('an export stopped by its consumer after a batch is still audited (rows handed out, complete: false)', async () => {
    const requestId = `req-export-partial-${Date.now()}`;
    const r = await svc().exportCsv({ ...ctx('alice'), requestId }, fx.itemsId, { sort: 'name:asc' }, { batchSize: 2 });
    const it = r.chunks[Symbol.asyncIterator]();
    expect((await it.next()).done).toBe(false);
    await it.return(undefined);
    const rows = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.table' and request_id = $2`, [fx.ws, requestId]);
    expect(rows.map((x) => x.data)).toEqual([{ filters: 0, groups: 0, search: false, sortKeys: 1, rows: 2, complete: false }]);
  });

  test('a mid-stream failure writes one partial audit entry; a refusal before the first byte writes none', async () => {
    const requestId = `req-export-fail-${Date.now()}`;
    const r = await svc().exportCsv({ ...ctx('alice'), requestId }, fx.itemsId, { sort: 'name:asc' }, { batchSize: 2 });
    const it = r.chunks[Symbol.asyncIterator]();
    await it.next();
    const spy = jest.spyOn(t.app.get(DbService), 'withTenant').mockRejectedValueOnce(new Error('boom'));
    try {
      await expect(it.next()).rejects.toThrow('boom');
    } finally {
      spy.mockRestore();
    }
    const rows = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.table' and request_id = $2`, [fx.ws, requestId]);
    expect(rows.map((x) => x.data)).toEqual([{ filters: 0, groups: 0, search: false, sortKeys: 1, rows: 2, complete: false }]);
  });

  test('a failing final audit write fails the export (no complete export without an audit trail)', async () => {
    const r = await svc().exportCsv(ctx('alice'), fx.itemsId, {}, { batchSize: 500 });
    const it = r.chunks[Symbol.asyncIterator]();
    await it.next();
    const spy = jest.spyOn(t.app.get(DbService), 'withTenant').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(it.next()).rejects.toThrow('audit down');
    } finally {
      spy.mockRestore();
    }
  });

  describe('large table', () => {
    let big: QueryFixture;
    beforeAll(async () => {
      big = await makeQueryFixture();
      const rel = await relOf(adminSql, big.itemsId);
      const name = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'name'`, [big.itemsId]))[0]!.physical_name;
      const amount = (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'amount'`, [big.itemsId]))[0]!.physical_name;
      await adminSql(`insert into ${rel} (${name}, ${amount}) select 'bulk ' || g, g from generate_series(1, 1200) g`);
    }, 60_000);

    test('1200 rows are exported in keyset batches, in order, exactly once', async () => {
      const r = await as('alice').get(`/v1/tables/${big.itemsId}/export`).query({ sort: 'row_no:asc' }).buffer(true).parse((res, cb) => {
        let d = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (d += c));
        res.on('end', () => cb(null, d));
      });
      expect(r.status).toBe(200);
      const rows = parseCsv(r.body as string);
      expect(rows).toHaveLength(1201);
      expect(rows.slice(1).map((x) => x[1])).toEqual(Array.from({ length: 1200 }, (_, i) => `bulk ${i + 1}`));
      expect(new Set(rows.slice(1).map((x) => x[0])).size).toBe(1200);
    });

    test('[security] a client that aborts mid-stream releases every DB connection; the pool keeps serving; the rows sent are audited', async () => {
      const app = t.app.get(QueryService).withTuning({ forceSlowList: true }); // 50 ms per batch: the abort lands mid-stream
      const pool = t.app.get<Pool>(PG_POOL);
      try {
        // supertest listens for us; the parser destroys the socket at the first chunk (a client going away mid-file)
        const got = await as('alice')
          .get(`/v1/tables/${big.itemsId}/export`)
          .query({ sort: 'row_no:asc' })
          .buffer(true)
          .parse((res, cb) => {
            res.once('data', (c: Buffer) => {
              (res as unknown as import('node:http').IncomingMessage).destroy();
              cb(null, c.length);
            });
          })
          .then((r) => r.body as number, () => 1);
        expect(got).toBeGreaterThan(0);
        // the server notices the disconnect at the next batch and stops: no client stays checked out
        const deadline = Date.now() + 5_000;
        let partial: { data: Record<string, unknown> }[] = [];
        while (Date.now() < deadline) {
          partial = await adminSql(`select data from public.audit_log where workspace_id = $1 and action = 'export.table' and data ? 'complete'`, [big.ws]);
          if (partial.length > 0 && pool.totalCount - pool.idleCount === 0) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(pool.totalCount - pool.idleCount).toBe(0);
        expect(pool.waitingCount).toBe(0);
        expect(partial).toHaveLength(1);
        expect(partial[0]!.data).toMatchObject({ complete: false });
        expect(partial[0]!.data.rows as number).toBeLessThan(1200);
        const [open] = await adminSql<{ n: number }>(`select count(*)::int as n from pg_stat_activity where application_name = 'wb-server' and state like 'idle in transaction%'`);
        expect(open!.n).toBe(0);
      } finally {
        app.withTuning({ forceSlowList: false });
      }
      // more parallel requests than the pool has connections: all served
      const results = await Promise.all(Array.from({ length: 25 }, () => as('alice').get(`/v1/tables/${big.itemsId}/rows`).query({ limit: '1' })));
      expect(results.map((x) => x.status)).toEqual(Array(25).fill(200));
    }, 30_000);

    test('default order (row_no desc) and a descending sort by a value column', async () => {
      const chunks = await drain(await svc().exportCsv({ ...ctx('alice'), workspaceId: big.ws }, big.itemsId, { sort: 'amount:desc' }, { batchSize: 500 }));
      const rows = parseCsv(chunks);
      const a = rows[0]!.indexOf('Amount');
      expect(rows.slice(1).map((x) => Number(x[a]))).toEqual(Array.from({ length: 1200 }, (_, i) => 1200 - i));
    });
  });

  describe('audit', () => {
    const auditRows = async (requestNeedle?: string) =>
      adminSql<{ action: string; target_type: string; target_id: string; data: Record<string, unknown>; actor_id: string }>(
        `select action, target_type, target_id, data, actor_id from public.audit_log where workspace_id = $1 and action = 'export.table' ${requestNeedle ? 'and request_id = $2' : ''} order by created_at`,
        requestNeedle ? [fx.ws, requestNeedle] : [fx.ws],
      );

    test('writes one export.table entry with counts and no cell data', async () => {
      const before = (await auditRows()).length;
      const filters = encodeFilters([{ column: 'stage', op: 'in', value: ['a'] }]);
      const r = await get('alice', { filters, search: 'apple' });
      expect(r.status).toBe(200);
      const after = await auditRows();
      expect(after).toHaveLength(before + 1);
      const e = after.at(-1)!;
      expect(e).toMatchObject({ action: 'export.table', target_type: 'table', target_id: fx.itemsId, actor_id: SEED.users.alice });
      expect(e.data).toEqual({ filters: 1, groups: 0, search: true, sortKeys: 1, rows: 2 });
      const dump = JSON.stringify(e);
      for (const leak of ['apple', 'Apple', 'dessert', 'example.com', 'stage']) expect(dump).not.toContain(leak);
    });

    test('a refused export (403, 422) writes no entry', async () => {
      const before = (await auditRows()).length;
      await grantAs('carol', { actions: ['view'] });
      expect((await get('carol')).status).toBe(403);
      expect((await get('alice', { viewAs: 'role:member' })).status).toBe(422);
      expect((await auditRows()).length).toBe(before);
    });

    test('an export of an empty result is audited with rows 0', async () => {
      const r = await get('alice', { filters: encodeFilters([{ column: 'name', op: 'eq', value: 'no such row' }]) });
      expect(table(r)).toHaveLength(1);
      expect((await auditRows()).at(-1)!.data).toMatchObject({ filters: 1, rows: 0 });
    });
  });
});

describe('[query] global search', () => {
  const searchUrl = (ws = fx.ws) => `/v1/workspaces/${ws}/search`;
  const search = async (q: string, extra: Record<string, string> = {}, user: SeedUser = 'alice', ws = fx.ws) => {
    const r = await as(user).get(searchUrl(ws)).query({ q, ...extra });
    if (r.status !== 200) throw new Error(`search ${q}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { tableId: string; tableName: string; row: { id: string; title: string | null }; displayId: string; snippet: string }[];
  };
  const itemsRel = () => relOf(adminSql, fx.itemsId);
  const insertItem = async (cells: Record<string, unknown>, extra = ''): Promise<string> => {
    const keys = Object.keys(cells);
    const cols = (await Promise.all(keys.map(async (k) => `"${await phys(k)}"`))).join(', ');
    const [row] = await adminSql<{ id: string }>(
      `insert into ${await itemsRel()} (${cols}${extra ? ', archived_at' : ''}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}${extra ? `, ${extra}` : ''}) returning id`,
      keys.map((k) => cells[k]),
    );
    return row!.id;
  };

  test('finds rows across tables with title, displayId and snippet', async () => {
    const hits = await search('acme');
    expect(hits).toContainEqual(expect.objectContaining({ tableId: fx.vendorsId, row: { id: fx.vendorRows.V1, title: 'V1 Acme' } }));
    expect(hits[0]!.snippet.toLowerCase()).toContain('acme');
    const v1 = hits.find((h) => h.row.id === fx.vendorRows.V1)!;
    expect(v1.displayId).toMatch(/^[A-Z]+-\d{4}$/);
    expect(v1.tableName).toBe('vendors');
    expect(v1.snippet).toBe('V1 Acme');
  });

  test('matching is case-insensitive', async () => {
    expect((await search('ACME')).map((h) => h.row.id)).toContain(fx.vendorRows.V1);
  });

  test('table param limits to one table', async () => {
    const hits = await search('apple', { table: fx.itemsId });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.tableId === fx.itemsId)).toBe(true);
  });

  test('a hit orders by table position then row_no desc (documented, deterministic)', async () => {
    const hits = await search('apple', { table: fx.itemsId });
    expect(hits.map((h) => h.row.title)).toEqual(['Apple pie', 'apple']); // row 4 before row 1
    expect(await search('apple', { table: fx.itemsId })).toEqual(hits);
  });

  test('q shorter than 3 characters, blank or longer than 200 → 422 invalid_filter', async () => {
    for (const q of ['ap', '  ', '', 'x'.repeat(201)]) {
      const r = await as('alice').get(searchUrl()).query({ q });
      expect([r.status, r.body.code]).toEqual([422, 'invalid_filter']);
    }
    const missing = await as('alice').get(searchUrl());
    expect(missing.status).toBe(422);
  });

  test('limit: default 20, max 50, 422 beyond or malformed', async () => {
    for (const limit of ['51', '0', '-1', 'abc', '1.5']) {
      const r = await as('alice').get(searchUrl()).query({ q: 'apple', limit });
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    }
    expect((await as('alice').get(searchUrl()).query({ q: 'apple', limit: '50' })).status).toBe(200);
  });

  test('at most 5 hits per table without `table`; `limit` caps the total; with `table` up to `limit`', async () => {
    for (let i = 0; i < 8; i++) await insertItem({ name: `limitcap ${i}` });
    const all = await search('limitcap');
    expect(all).toHaveLength(5);
    expect(all.map((h) => h.row.title)).toEqual(['limitcap 7', 'limitcap 6', 'limitcap 5', 'limitcap 4', 'limitcap 3']);
    expect(await search('limitcap', { limit: '3' })).toHaveLength(3);
    expect(await search('limitcap', { table: fx.itemsId })).toHaveLength(8);
    expect(await search('limitcap', { table: fx.itemsId, limit: '2' })).toHaveLength(2);
  });

  test('a term only in an archived row → no hit', async () => {
    await insertItem({ name: 'archivedonly thing' }, 'now()');
    expect(await search('archivedonly')).toEqual([]);
  });

  test('an archived table is not searched and `table` on it is 404', async () => {
    await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [fx.vendorsId]);
    try {
      expect((await search('acme')).some((h) => h.tableId === fx.vendorsId)).toBe(false);
      expect((await as('alice').get(searchUrl()).query({ q: 'acme', table: fx.vendorsId })).status).toBe(404);
    } finally {
      await adminSql(`update public.data_tables set archived_at = null where id = $1`, [fx.vendorsId]);
    }
  });

  test('[access] a table without view is skipped silently; `table` on it is 404', async () => {
    fake.grant('carol', fx.vendorsId, { actions: [] });
    const hits = await search('acme', {}, 'carol');
    expect(hits.some((h) => h.tableId === fx.vendorsId)).toBe(false);
    const r = await as('carol').get(searchUrl()).query({ q: 'acme', table: fx.vendorsId });
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    fake.reset();
    expect((await search('acme', {}, 'carol')).some((h) => h.tableId === fx.vendorsId)).toBe(true);
  });

  test('[access] the snippet and the match never use a hidden column; a hidden title falls back to the displayId', async () => {
    const id = await insertItem({ name: 'zebra crossing', notes: 'the zebra herd' });
    const visibleHit = (await search('zebra', { table: fx.itemsId })).find((h) => h.row.id === id)!;
    expect(visibleHit.row.title).toBe('zebra crossing');
    expect(visibleHit.snippet).toBe('zebra crossing'); // first visible searchable column in table order
    await grantAs('carol', { columns: { name: 'hidden' } });
    const noName = (await search('zebra', { table: fx.itemsId }, 'carol')).find((h) => h.row.id === id)!;
    expect(noName.snippet).toBe('the zebra herd');
    expect(noName.snippet).not.toContain('crossing');
    expect(noName.row.title).toBe(noName.displayId);
    await grantAs('carol', { columns: { name: 'hidden', notes: 'hidden' } });
    expect((await search('zebra', { table: fx.itemsId }, 'carol')).some((h) => h.row.id === id)).toBe(false);
    // a term found only in a hidden column
    await grantAs('carol', { columns: { notes: 'hidden' } });
    expect((await search('dessert', { table: fx.itemsId }, 'carol'))).toEqual([]);
    expect((await search('dessert', { table: fx.itemsId }, 'alice')).length).toBe(1);
  });

  test('[access] row scope of the view action applies', async () => {
    await grantAs('carol', { view: { sql: `"r"."${await phys('name')}" = $1`, params: ['apple'] } });
    const hits = await search('apple', { table: fx.itemsId }, 'carol');
    expect(hits.map((h) => h.row.title)).toEqual(['apple']);
  });

  test('[access] without `table`, each table is searched with its OWN column access (not the first table\'s)', async () => {
    const id = await insertItem({ name: 'quokka island' });
    expect((await search('quokka', {}, 'carol')).map((h) => h.row.id)).toEqual([id]);
    await grantAs('carol', { columns: { name: 'hidden' } }); // vendors (searched first) keeps `name` visible
    expect(await search('quokka', {}, 'carol')).toEqual([]);
    expect((await search('acme', {}, 'carol')).some((h) => h.tableId === fx.vendorsId)).toBe(true);
  });

  test('[access] without `table`, the view row scope of each table applies', async () => {
    await grantAs('carol', { view: { sql: `"r"."${await phys('name')}" = $1`, params: ['apple'] } });
    const hits = await search('apple', {}, 'carol');
    expect(hits.filter((h) => h.tableId === fx.itemsId).map((h) => h.row.title)).toEqual(['apple']);
  });

  test('the whole request is bounded by a time budget (later tables are absent, not an error)', async () => {
    const deps = { db: t.app.get(DbService), access: t.app.get(ROW_ACCESS), catalog: t.app.get(TableCatalog), statementTimeoutMs: 1500 };
    expect((await globalSearch(deps, ctx('alice'), 'acme', { limit: 20 })).length).toBeGreaterThan(0);
    const started = Date.now();
    expect(await globalSearch({ ...deps, budgetMs: 20, slow: true }, ctx('alice'), 'acme', { limit: 20 })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await globalSearch({ ...deps, budgetMs: 0 }, ctx('alice'), 'acme', { limit: 20 })).toEqual([]);
  });

  test('a listed table whose meta the read transaction cannot load (lagging replica, deleted meanwhile) is skipped, not a 404', async () => {
    const real = t.app.get(TableCatalog);
    const catalog = Object.assign(Object.create(real) as TableCatalog, {
      load: (tx: never, id: string, scope?: never) => (id === fx.itemsId ? Promise.reject(new PlatformError('not_found', 'Not found')) : real.load(tx, id, scope)),
    });
    const deps = { db: t.app.get(DbService), access: t.app.get(ROW_ACCESS), catalog, statementTimeoutMs: 1500 };
    const hits = await globalSearch(deps, ctx('alice'), 'apple', { limit: 20 });
    expect(hits.every((h) => h.tableId !== fx.itemsId)).toBe(true);
    expect(await globalSearch(deps, ctx('alice'), 'apple', { limit: 20, tableId: fx.itemsId })).toEqual([]);
    expect((await globalSearch(deps, ctx('alice'), 'acme', { limit: 20 })).some((h) => h.tableId === fx.vendorsId)).toBe(true);
  });

  test('a link or member value is not searched through the resolved names', async () => {
    const hits = await search('acme');
    expect(hits.every((h) => h.tableId === fx.vendorsId)).toBe(true); // items link to V1 Acme but are not hits
    const [carol] = await adminSql<{ n: string }>(`select coalesce(nullif(full_name, ''), email) as n from public.profiles where id = $1`, [SEED.users.carol]);
    expect(await search(carol!.n, { table: fx.itemsId })).toEqual([]);
  });

  test('LIKE metacharacters are literal', async () => {
    const pct = await insertItem({ name: 'sale 100%_sure' });
    await insertItem({ name: 'sale 100xxsure' });
    const hits = await search('100%_', { table: fx.itemsId });
    expect(hits.map((h) => h.row.id)).toEqual([pct]);
    expect(await search('%%%', { table: fx.itemsId })).toEqual([]);
    expect(await search('___', { table: fx.itemsId })).toEqual([]);
    expect((await search('x\\y', { table: fx.itemsId })).length).toBe(1); // the phone 'x\y'
  });

  test('a long value is cut to ≤ 120 characters around the match', async () => {
    const id = await insertItem({ name: 'longone', notes: `${'a'.repeat(300)} needle ${'b'.repeat(300)}` });
    const hit = (await search('needle', { table: fx.itemsId })).find((h) => h.row.id === id)!;
    expect(hit.snippet.length).toBeLessThanOrEqual(120);
    expect(hit.snippet).toContain('needle');
  });

  test('a table that times out is skipped, not an error', async () => {
    const svc = new QueryService(t.app.get(DbService), t.app.get(ROW_ACCESS), t.app.get(AccessService)).withTuning({ statementTimeoutMs: 10, forceSlowList: true });
    expect(await svc.globalSearch(ctx('alice'), 'acme', { limit: 20 })).toEqual([]);
    const ok = new QueryService(t.app.get(DbService), t.app.get(ROW_ACCESS), t.app.get(AccessService));
    expect((await ok.globalSearch(ctx('alice'), 'acme', { limit: 20 })).length).toBeGreaterThan(0);
  });

  test('[security] a caller in two workspaces never sees the other one; foreign `table` is 404', async () => {
    const other = await makeQueryFixture(); // alice owns both workspaces
    const hitsA = await search('acme');
    expect(hitsA.length).toBeGreaterThan(0);
    expect(hitsA.every((h) => h.tableId === fx.vendorsId || h.tableId === fx.itemsId)).toBe(true);
    const hitsB = await search('acme', {}, 'alice', other.ws);
    expect(hitsB.map((h) => h.tableId)).toEqual([other.vendorsId]);
    const r = await as('alice').get(searchUrl()).query({ q: 'acme', table: other.vendorsId });
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    const bad = await as('alice').get(searchUrl()).query({ q: 'acme', table: 'not-a-uuid' });
    expect(bad.status).toBe(404);
  });

  test('[security] zed gets 404 on Acme search', async () => {
    const r = await as('zed').get(searchUrl()).query({ q: 'acme' });
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
  });
});

describe('[query] export rate limit is per caller', () => {
  const { capacity } = QUERY_RATE_LIMITS.export;
  const exportOnce = (user: SeedUser) => as(user).get(url()).buffer(true);

  test('two users of one workspace each get their own 10 exports', async () => {
    await grantAs('carol', { actions: ['view', 'export'] });
    for (let i = 0; i < capacity; i++) expect((await exportOnce('alice')).status).toBe(200);
    for (let i = 0; i < capacity; i++) expect((await exportOnce('carol')).status).toBe(200);
  });

  test('the 11th export of one user is 429 rate_limited with Retry-After; the other user still succeeds', async () => {
    await grantAs('carol', { actions: ['view', 'export'] });
    for (let i = 0; i < capacity; i++) expect((await exportOnce('alice')).status).toBe(200);
    const limited = await exportOnce('alice');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: expect.any(Number) } });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await exportOnce('carol')).status).toBe(200);
  });
});
