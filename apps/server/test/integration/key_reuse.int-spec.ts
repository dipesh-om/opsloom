import type { ColumnDTO, TableDTO } from '@wb/types';
import { TypeChangeConfig } from '../../src/modules/tables/ddl/type-backfill.consumer';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { runMaintenanceJobs } from '../support/jobs';
import { relOf } from '../support/physical';

// Track A Task 9: soft delete renames the physical column to d_<hex> and frees the key at once; the purge drops the
// tombstone and never touches a new column that took the key.

jest.setTimeout(120_000);

const fakeAccess = new FakeRowAccess();
let t: TestApp;
let ws: string;
beforeAll(async () => {
  t = await createTestApp({ providers: [fakeAccess.provider()] });
  fakeAccess.delegateTo(t.app.get(AccessService));
  ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const hex = (id: string): string => id.replace(/-/g, '');
let seq = 0;
const key = (p: string): string => `${p}_${++seq}`;

const physicalColumns = async (tbl: TableDTO): Promise<string[]> =>
  (await adminSql<{ attname: string }>(`select attname from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped`, [await relOf(adminSql, tbl.id)])).map((r) => r.attname);

async function addColumn(tbl: TableDTO, req: ReturnType<typeof colReq>): Promise<ColumnDTO> {
  const r = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send(req);
  expect(r.status).toBe(201);
  return r.body as ColumnDTO;
}

const del = async (id: string): Promise<void> => {
  const r = await as('bob').delete(`/v1/columns/${id}`);
  expect(r.status).toBe(204);
};

const storedOf = async (id: string) =>
  (await adminSql<{ physical_name: string; hidden: boolean; deleted_at: string | null }>(`select physical_name, hidden, deleted_at::text from public.data_columns where id = $1`, [id]))[0];

describe('[tables] key reuse after a column delete', () => {
  test('delete frees the key at once; a purge after the reuse drops only the tombstone', async () => {
    const tbl = await makeTable(ws, 'bob', key('reuse_a'), [colReq('text', { key: 'name' }), colReq('text', { key: 'keep' })]);
    const old = tbl.columns.find((c) => c.key === 'name')!;
    await del(old.id);
    expect(await storedOf(old.id)).toMatchObject({ physical_name: `d_${hex(old.id)}`, hidden: true });
    expect((await storedOf(old.id)).deleted_at).not.toBeNull();
    expect(await physicalColumns(tbl)).toEqual(expect.arrayContaining([`d_${hex(old.id)}`]));
    expect(await physicalColumns(tbl)).not.toContain('name');

    const fresh = await addColumn(tbl, colReq('number', { key: 'name' })); // reuses the key before any purge
    expect(await storedOf(fresh.id)).toMatchObject({ physical_name: 'name', hidden: false });
    const row = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 7 } });
    expect(row.status).toBe(201);

    await runMaintenanceJobs(t); // the purge
    const cols = await physicalColumns(tbl);
    expect(cols).not.toContain(`d_${hex(old.id)}`);
    expect(cols).toContain('name');
    expect((await adminSql<{ v: string }>(`select name::text v from ${await relOf(adminSql, tbl.id)}`))[0].v).toBe('7');
  });

  test('deleting a required column does not block inserts before the purge', async () => {
    const tbl = await makeTable(ws, 'bob', key('reuse_req'), [
      colReq('text', { key: 'name', required: true }),
      colReq('multi_select', { key: 'tags', required: true }),
      colReq('text', { key: 'keep' }),
    ]);
    await del(tbl.columns.find((c) => c.key === 'name')!.id);
    await del(tbl.columns.find((c) => c.key === 'tags')!.id);
    const row = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { keep: 'x' } });
    expect(row.status).toBe(201);
  });

  test('purge first, then reuse', async () => {
    const tbl = await makeTable(ws, 'bob', key('reuse_b'), [colReq('text', { key: 'name' })]);
    const old = tbl.columns.find((c) => c.key === 'name')!;
    await del(old.id);
    await runMaintenanceJobs(t);
    expect(await physicalColumns(tbl)).not.toEqual(expect.arrayContaining([`d_${hex(old.id)}`]));
    const fresh = await addColumn(tbl, colReq('text', { key: 'name' }));
    expect(await storedOf(fresh.id)).toMatchObject({ physical_name: 'name' });
    expect(await physicalColumns(tbl)).toContain('name');
  });

  test('a delete bumps schema_version once and the purge does not', async () => {
    const tbl = await makeTable(ws, 'bob', key('reuse_v'), [colReq('text', { key: 'name' })]);
    const version = async () => (await adminSql<{ v: string }>(`select schema_version::text v from public.data_tables where id = $1`, [tbl.id]))[0].v;
    const before = Number(await version());
    await del(tbl.columns.find((c) => c.key === 'name')!.id);
    expect(Number(await version())).toBe(before + 1);
    await runMaintenanceJobs(t);
    expect(Number(await version())).toBe(before + 1);
  });

  test('a delete during a type change leaves no n_ column, shadow trigger or shadow index', async () => {
    const cfg = t.app.get(TypeChangeConfig);
    const saved = cfg.warnRows;
    cfg.warnRows = 10;
    try {
      const tbl = await makeTable(ws, 'bob', key('reuse_c'), [colReq('text', { key: 'qty' })]);
      for (let i = 1; i <= 11; i++) expect((await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { qty: String(i) } })).status).toBe(201);
      const col = tbl.columns.find((c) => c.key === 'qty')!;
      const r = await as('bob').post(`/v1/columns/${col.id}/change-type`).send({ type: 'number', dryRun: false });
      expect(r.body.warnings).toContain('backfill_queued');
      expect(await physicalColumns(tbl)).toContain(`n_${hex(col.id)}`);

      await del(col.id);
      await runMaintenanceJobs(t); // the stale backfill message and the purge

      const rel = await relOf(adminSql, tbl.id);
      expect(await physicalColumns(tbl)).not.toEqual(expect.arrayContaining([`n_${hex(col.id)}`]));
      expect(await physicalColumns(tbl)).not.toContain(`d_${hex(col.id)}`);
      expect((await adminSql<{ tgname: string }>(`select tgname from pg_trigger where tgrelid = $1::regclass and not tgisinternal`, [rel])).map((x) => x.tgname)).not.toContain(`wb_shadow_${hex(col.id)}`);
      const idx = await adminSql<{ indexdef: string }>(`select indexdef from pg_indexes where indexdef like $1`, [`%${hex(col.id)}%`]);
      expect(idx).toEqual([]);
      expect(await storedOf(col.id)).toMatchObject({ physical_name: `d_${hex(col.id)}` });
    } finally {
      cfg.warnRows = saved;
    }
  });
});
