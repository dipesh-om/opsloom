import { type ModuleDTO, type RowDTO, type TableDTO, uuidv7 } from '@wb/types';

import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setGrant } from '../support/factories';
import { as } from '../support/http';
import { ensureBucket } from '../support/storage';
import { columnPhysicalOf, relOf } from '../support/physical';

// Post-rebase (Track K merged): A's routes against the REAL `AccessService` bound on `ROW_ACCESS` — no
// `FakeRowAccess`, no `makeTable` default member grant. A plain member holds only what K's grants give: the module
// default (`view`, `comment`) or an explicit `table_access` row. Every denial here would have passed silently under
// the old `MembershipRowAccess` fallback (every member could view/create/edit/delete every row).

jest.setTimeout(60_000);

let t: TestApp;
beforeAll(async () => {
  await ensureBucket('table-files', 26_214_400);
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let ws: string;
let tbl: TableDTO;
let fileColumnId: string;
let row: RowDTO;

beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  tbl = await makeTable(ws, 'bob', 'real_access', [colReq('text', { key: 'name' }), colReq('file', { key: 'att' }), colReq('datetime', { key: 'due' })], {
    memberActions: null,
  });
  fileColumnId = tbl.columns.find((c) => c.key === 'att')!.id;
  const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'first' } });
  expect(r.status).toBe(201);
  row = r.body as RowDTO;
});

const rel = (): Promise<string> => relOf(adminSql, tbl.id);

const upload = (rowId: string) =>
  as('carol').post(`/v1/tables/${tbl.id}/files/upload-url`).send({ columnId: fileColumnId, rowId, name: 'a.txt', size: 5, mime: 'text/plain' });

const listedTableIds = async (): Promise<string[]> => {
  const r = await as('carol').get(`/v1/workspaces/${ws}/modules`);
  expect(r.status).toBe(200);
  return (r.body as ModuleDTO[]).flatMap((m) => m.tables.map((x) => x.id));
};

describe('[security] A routes under the real AccessService', () => {
  test('member with only the module default (view, comment): reads succeed, every write is 403 forbidden', async () => {
    expect(await listedTableIds()).toContain(tbl.id);
    expect((await as('carol').get(`/v1/tables/${tbl.id}`)).status).toBe(200);
    expect((await as('carol').get(`/v1/tables/${tbl.id}/rows/${row.id}`)).status).toBe(200);

    const denied = [
      await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x' } }),
      await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'x' }, expectedVersion: row.version }),
      await as('carol').post(`/v1/tables/${tbl.id}/rows/${row.id}/archive`),
      await upload(uuidv7()),
      await upload(row.id),
    ];
    for (const r of denied) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('forbidden');
    }
    // An unknown id answers exactly like a live one (forbidden), so bulk PATCH is no existence oracle without `edit`.
    const ghost = uuidv7();
    const bulk = await as('carol').patch(`/v1/tables/${tbl.id}/rows`).send({ rowIds: [row.id, ghost], values: { name: 'x' } });
    expect(bulk.status).toBe(200);
    expect(bulk.body).toEqual({
      updated: [],
      failed: [expect.objectContaining({ rowId: row.id, code: 'forbidden' }), expect.objectContaining({ rowId: ghost, code: 'forbidden' })],
    });
    // DDL stays behind manage_tables (assertPermission), not table access.
    const ddl = await as('carol').post(`/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'extra' }));
    expect(ddl.status).toBe(403);
    expect(ddl.body.code).toBe('missing_permission');
  });

  test('member with an empty table grant: table and row are 404, not listed; writes are refused', async () => {
    await setGrant(ws, tbl.id, 'member', []);
    expect(await listedTableIds()).not.toContain(tbl.id);
    for (const r of [await as('carol').get(`/v1/tables/${tbl.id}`), await as('carol').get(`/v1/tables/${tbl.id}/rows/${row.id}`)]) {
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('not_found');
    }
    for (const r of [await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x' } }), await upload(uuidv7())]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('forbidden');
    }
    expect(await adminSql(`select 1 from ${await rel()} where id <> $1`, [row.id])).toEqual([]);
    // A stale expectedVersion must not turn into a version_conflict carrying the unreadable row's values.
    const stale = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'x' }, expectedVersion: row.version + 7 });
    expect(stale.status).toBe(404);
    expect(stale.body.code).toBe('not_found');
    expect(JSON.stringify(stale.body)).not.toContain('first');
  });

  test('edit or delete granted without view: the row is not_found for PATCH, archive and upload-url', async () => {
    await setGrant(ws, tbl.id, 'member', ['edit', 'delete']);
    for (const r of [
      await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'x' }, expectedVersion: row.version }),
      await as('carol').post(`/v1/tables/${tbl.id}/rows/${row.id}/archive`),
      await upload(row.id),
    ]) {
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('not_found');
    }
    const [rec] = await adminSql<{ name: string; archived_at: unknown }>(
      `select ${await columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === 'name')!.id)} as name, archived_at from ${await rel()} where id = $1`,
      [row.id],
    );
    expect(rec).toEqual({ name: 'first', archived_at: null });
  });

  test('the default member grant of makeTable is what lets a member write (control for the tests above)', async () => {
    await setGrant(ws, tbl.id, 'member', ['view', 'create', 'edit', 'delete']);
    expect((await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'mine' } })).status).toBe(201);
    expect((await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'x' }, expectedVersion: row.version })).status).toBe(200);
    expect((await upload(uuidv7())).status).toBe(201);
  });
});

describe('[rows] post-rebase regressions', () => {
  test('bulk PATCH with an unknown row id fails not_found and creates no row', async () => {
    const ghost = uuidv7();
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows`).send({ rowIds: [row.id, ghost], values: { name: 'Z' } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ updated: [row.id], failed: [expect.objectContaining({ rowId: ghost, code: 'not_found' })] });
    expect(await adminSql(`select 1 from ${await rel()} where id = $1`, [ghost])).toEqual([]);
  });

  test('re-sending an unchanged datetime value does not bump the version (timestamptz comes back as a Date)', async () => {
    const set = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { due: '2026-09-27T06:30:00.000Z' }, expectedVersion: row.version });
    expect(set.status).toBe(200);
    expect(set.body.values.due).toBe('2026-09-27T06:30:00.000Z');
    const same = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { due: '2026-09-27T12:00:00+05:30' }, expectedVersion: set.body.version });
    expect(same.status).toBe(200);
    expect(same.body.version).toBe(set.body.version);
    expect(same.body.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});
