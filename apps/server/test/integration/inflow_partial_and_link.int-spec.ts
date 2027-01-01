import { type InflowConnection, type InflowRun, type InflowSync, type SignedUploadDTO, type TableDTO, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { uploadWithToken } from '../support/storage';

// Two generic rules of an inflow upsert, which the feed specs of the old demo world used to show by accident:
//  (a) a sync whose mapping covers only some columns leaves the other columns of an existing row as they are;
//  (b) a link transform that returns null leaves the link empty without failing the row, and a later run, after the source changed, sets it.
// Both run a real CSV import (the same upsert path as a REST or webhook run) against a real table.
describe('[inflow] partial-column upsert and a link transform that finds nothing', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  let ws: string;
  let conn: InflowConnection;
  const S = (name: string): string => `$["${name}"]`;

  const importCsv = async (s: InflowSync, content: string): Promise<InflowRun> => {
    const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'in.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    const r = await as('bob').post(`/v1/inflow/syncs/${s.id}/csv`).send({ path: signed.path }).expect(201);
    return runInflowToCompletion((r.body as InflowRun).id, { ignoreDelay: true });
  };
  const metaOf = (table: TableDTO): Promise<TableMeta> => t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
  const cols = (table: TableDTO): Record<string, string> => Object.fromEntries(table.columns.map((c) => [c.key, c.id]));

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    conn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 1000 where workspace_id = $1`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('(a) a mapping that covers only some columns leaves the other columns of an existing row as they are', async () => {
    const table = await makeTable(ws, 'alice', 'partial_up', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
      colReq('text', { key: 'note', label: 'Note' }),
    ]);
    const c = cols(table);
    const meta = await metaOf(table);
    const pc = (key: string): string => `"${meta.columnsByKey.get(key)!.physicalName}"`;
    const rowsNow = (): Promise<{ k: string; name: string | null; amount: string | null; note: string | null }[]> =>
      adminSql(`select ${pc('ext_id')} k, ${pc('name')} name, ${pc('amount')}::text amount, ${pc('note')} note from ${meta.schema}.${meta.physicalName} order by 1`);

    // the full sync writes every column
    const full = await makeSync(table.id, conn.id, {
      name: 'Full', stream: 'file', upsertKeyColumnId: c.ext_id!,
      mapping: [{ source: S('id'), columnId: c.ext_id! }, { source: S('name'), columnId: c.name! }, { source: S('amount'), columnId: c.amount! }, { source: S('note'), columnId: c.note! }],
    }, { by: 'bob' });
    expect(await importCsv(full, 'id,name,amount,note\nr1,Ann,1,first\nr2,Bob,2,second\n')).toMatchObject({ status: 'succeeded', rowsInserted: 2 });

    // a second sync on the same table maps the key and the amount only
    const partial = await makeSync(table.id, conn.id, {
      name: 'Amount only', stream: 'file', upsertKeyColumnId: c.ext_id!,
      mapping: [{ source: S('id'), columnId: c.ext_id! }, { source: S('amount'), columnId: c.amount! }],
    }, { by: 'bob' });
    const run = await importCsv(partial, 'id,amount\nr1,10\nr2,2\n');
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 0, rowsUpdated: 1, rowsUnchanged: 1, rowsFailed: 0 });
    // r1's amount changed; its name and note are still there; r2 is untouched
    expect(await rowsNow()).toEqual([
      { k: 'r1', name: 'Ann', amount: '10', note: 'first' },
      { k: 'r2', name: 'Bob', amount: '2', note: 'second' },
    ]);
  });

  test('(b) a link transform that returns null leaves the link empty and the row succeeds; a re-sync after the source changed sets it', async () => {
    const vendors = await makeTable(ws, 'alice', 'vendors_lnk', [colReq('text', { key: 'name', label: 'Name' })]);
    const v1 = ((await as('alice').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'V1' } }).expect(201)).body as { id: string }).id;
    const orders = await makeTable(ws, 'alice', 'orders_lnk', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('link', { key: 'vendor', label: 'Vendor', linkTableId: vendors.id }),
    ]);
    const c = cols(orders);
    const meta = await metaOf(orders);
    const pc = (key: string): string => `"${meta.columnsByKey.get(key)!.physicalName}"`;
    const linkOf = async (k: string): Promise<string | null> =>
      (await adminSql<{ v: string | null }>(`select ${pc('vendor')}::text v from ${meta.schema}.${meta.physicalName} where ${pc('ext_id')} = $1`, [k]))[0]!.v;

    // a published Function: the vendor of a code, or null for a code that no vendor has
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'vendor_of', name: 'vendor_of' }).expect(201)).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`).expect(200)).body as { id: string };
    const obj = { type: 'object', 'x-wb-type': 'object', properties: {} };
    const out = { type: ['string', 'null'], 'x-wb-type': 'link', format: 'uuid', 'x-wb-table': vendors.id };
    await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: out, code: `(i) => (i.value === 'V1' ? '${v1}' : null)`, tests: [] }).expect(200);
    await adminSql(`update function_versions set status = 'published', published_at = now() where id = $1`, [d.id]);
    await adminSql(`update functions set published_version_id = $2 where id = $1`, [f.id, d.id]);

    const s = await makeSync(orders.id, conn.id, {
      name: 'Orders', stream: 'file', upsertKeyColumnId: c.ext_id!,
      mapping: [{ source: S('id'), columnId: c.ext_id! }, { source: S('vendor'), columnId: c.vendor!, transform: { functionId: f.id, versionId: d.id, bindings: [] } }],
    }, { by: 'bob' });

    // the source names a vendor that does not exist (yet): the link is empty and nothing fails
    const first = await importCsv(s, 'id,vendor\no1,V9\no2,V1\n');
    expect(first).toMatchObject({ status: 'succeeded', rowsInserted: 2, rowsFailed: 0 });
    expect(await linkOf('o1')).toBeNull();
    expect(await linkOf('o2')).toContain(v1);

    // the source changed: the same key now names the vendor, and the re-sync sets the link
    const second = await importCsv(s, 'id,vendor\no1,V1\no2,V1\n');
    expect(second).toMatchObject({ status: 'succeeded', rowsInserted: 0, rowsUpdated: 1, rowsUnchanged: 1, rowsFailed: 0 });
    expect(await linkOf('o1')).toContain(v1);
  });
});
