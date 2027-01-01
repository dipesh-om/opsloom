import { type RowDTO, type SignedUploadDTO, uuidv7 } from '@wb/types';
import { StorageService } from '../../src/common/storage/storage.service';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { adminSql } from '../support/db';
import { as } from '../support/http';
import { runPurgeJobs } from '../support/jobs';
import { ensureBucket, uploadWithToken } from '../support/storage';

// Task 15 (02-interfaces.md §3, decisions A-6/X3): file columns — signed upload URLs
// (`POST /v1/tables/:id/files/upload-url`) and file cell checks in `validateValues` (row-values.ts). Tag `[rows]`
// (matches rows_write.int-spec.ts / rows_endpoints.int-spec.ts / columns_types.int-spec.ts).
//
// `table-files` is created by N's 0007 migration, not on this branch: `ensureBucket` (test/support/storage.ts)
// creates it here, in test setup only (never in a migration).

jest.setTimeout(60_000);

let t: TestApp;
const fakeAccess = new FakeRowAccess();

beforeAll(async () => {
  await ensureBucket('table-files', 26_214_400);
  t = await createTestApp({ providers: [fakeAccess.provider()] });
  fakeAccess.delegateTo(t.app.get(AccessService));
});
afterEach(() => fakeAccess.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let ws: string;
let tableId: string;
let fileColumnId: string;

beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member' })).id;
  const tbl = await makeTable(ws, 'bob', 'docs', [colReq('text', { key: 'name' }), colReq('file', { key: 'attachments' })]);
  tableId = tbl.id;
  fileColumnId = tbl.columns.find((c) => c.key === 'attachments')!.id;
});

async function uploadUrl(user: 'bob' | 'carol' | 'dave' | 'zed', body: Record<string, unknown>) {
  return as(user).post(`/v1/tables/${tableId}/files/upload-url`).send(body);
}

async function createRow(values: Record<string, unknown>, id?: string): Promise<RowDTO> {
  const r = await as('bob')
    .post(`/v1/tables/${tableId}/rows`)
    .send(id === undefined ? { values } : { id, values });
  if (r.status !== 201) throw new Error(`createRow failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as RowDTO;
}

async function patchRow(row: { id: string; version: number }, values: Record<string, unknown>) {
  return as('bob')
    .patch(`/v1/tables/${tableId}/rows/${row.id}`)
    .send({ values, expectedVersion: row.version });
}

describe('[rows] file column uploads', () => {
  test('upload-url for an existing row returns a signed URL under the row folder; upload + save stores storage metadata', async () => {
    const row = await createRow({ name: 'A' });

    const u = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(u.status).toBe(201);
    const dto = u.body as SignedUploadDTO;
    expect(dto.path.startsWith(`${ws}/${tableId}/${row.id}/`)).toBe(true);
    expect(dto.path.endsWith('-a.txt')).toBe(true);
    expect(Date.parse(dto.expiresAt)).toBeGreaterThan(Date.now());

    await uploadWithToken(dto, 'hello', 'text/plain');

    // The client lies about size/mime here (999 / text/html); the write stores the storage object's real ones.
    const saved = await patchRow(row, { attachments: [{ path: dto.path, name: 'a.txt', size: 999, mime: 'text/html' }] });
    expect(saved.status).toBe(200);
    expect(saved.body.values.attachments).toEqual([{ path: dto.path, name: 'a.txt', size: 5, mime: 'text/plain' }]);
  });

  test('a new row id: upload before create, then create with that id', async () => {
    const rowId = uuidv7();
    const u = await uploadUrl('bob', { columnId: fileColumnId, rowId, name: 'b.txt', size: 7, mime: 'text/plain' });
    expect(u.status).toBe(201);
    const dto = u.body as SignedUploadDTO;
    await uploadWithToken(dto, 'welcome', 'text/plain');

    const created = await createRow({ name: 'B', attachments: [{ path: dto.path, name: 'b.txt', size: 1, mime: 'application/octet-stream' }] }, rowId);
    expect(created.id).toBe(rowId);
    expect(created.values.attachments).toEqual([{ path: dto.path, name: 'b.txt', size: 7, mime: 'text/plain' }]);
  });

  test('upper-case table and row ids in the upload URL and the PATCH still give a canonical path the write accepts', async () => {
    const row = await createRow({ name: 'U' });
    const u = await as('bob')
      .post(`/v1/tables/${tableId.toUpperCase()}/files/upload-url`)
      .send({ columnId: fileColumnId, rowId: row.id.toUpperCase(), name: 'u.txt', size: 2, mime: 'text/plain' });
    expect(u.status).toBe(201);
    const dto = u.body as SignedUploadDTO;
    expect(dto.path.startsWith(`${ws}/${tableId}/${row.id}/`)).toBe(true);
    await uploadWithToken(dto, 'hi', 'text/plain');

    const saved = await as('bob')
      .patch(`/v1/tables/${tableId}/rows/${row.id.toUpperCase()}`)
      .send({ values: { attachments: [{ path: dto.path, name: 'u.txt', size: 2, mime: 'text/plain' }] }, expectedVersion: row.version });
    expect(saved.status).toBe(200);
    expect(saved.body.values.attachments).toEqual([{ path: dto.path, name: 'u.txt', size: 2, mime: 'text/plain' }]);
  });

  test('26 MB → 413 file_too_large', async () => {
    const row = await createRow({ name: 'C' });
    const r = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'big.txt', size: 26_214_401, mime: 'text/plain' });
    expect(r.status).toBe(413);
    expect(r.body.code).toBe('file_too_large');
  });

  test('image/svg+xml → 415 mime_not_allowed (not on the allow-list)', async () => {
    const row = await createRow({ name: 'D' });
    const r = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'x.svg', size: 10, mime: 'image/svg+xml' });
    expect(r.status).toBe(415);
    expect(r.body.code).toBe('mime_not_allowed');
  });

  test('application/pdf named x.exe → 415 mime_not_allowed (extension must match the mime)', async () => {
    const row = await createRow({ name: 'E' });
    const r = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'x.exe', size: 10, mime: 'application/pdf' });
    expect(r.status).toBe(415);
    expect(r.body.code).toBe('mime_not_allowed');
  });

  test('application/zip → 415 mime_not_allowed (not on the allow-list)', async () => {
    const row = await createRow({ name: 'F' });
    const r = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'x.zip', size: 10, mime: 'application/zip' });
    expect(r.status).toBe(415);
    expect(r.body.code).toBe('mime_not_allowed');
  });

  test('a non-file column → 422 unknown_column', async () => {
    const row = await createRow({ name: 'G' });
    const tbl = await as('bob').get(`/v1/tables/${tableId}`);
    const nameColumnId = tbl.body.columns.find((c: { key: string }) => c.key === 'name').id as string;
    const r = await uploadUrl('bob', { columnId: nameColumnId, rowId: row.id, name: 'x.txt', size: 10, mime: 'text/plain' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('unknown_column');
  });

  test('a path in another row\'s folder, containing "..", or never uploaded → invalid_values "File not found"', async () => {
    const row = await createRow({ name: 'H' });
    const other = await createRow({ name: 'I' });

    const elsewhere = await patchRow(row, { attachments: [{ path: `${ws}/${tableId}/${other.id}/x-a.txt`, name: 'a.txt', size: 1, mime: 'text/plain' }] });
    expect(elsewhere.status).toBe(422);
    expect(elsewhere.body.details.errors.attachments).toBe('File not found');

    const traversal = await patchRow(row, { attachments: [{ path: `${ws}/${tableId}/${row.id}/../${other.id}/x`, name: 'a.txt', size: 1, mime: 'text/plain' }] });
    expect(traversal.status).toBe(422);
    expect(traversal.body.details.errors.attachments).toBe('File not found');

    const neverUploaded = await patchRow(row, { attachments: [{ path: `${ws}/${tableId}/${row.id}/${uuidv7()}-a.txt`, name: 'a.txt', size: 1, mime: 'text/plain' }] });
    expect(neverUploaded.status).toBe(422);
    expect(neverUploaded.body.details.errors.attachments).toBe('File not found');
  });

  test('upload-url records the issued path; a path registered as a row attachment (live or soft-deleted) is never a file cell → "File not found" (P Task 5, M2)', async () => {
    const row = await createRow({ name: 'M2' });
    const u = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    const path = (u.body as SignedUploadDTO).path;
    expect(await adminSql(`select 1 from public.row_file_uploads where workspace_id = $1 and path = $2 and column_id = $3`, [ws, path, fileColumnId])).toHaveLength(1);
    await uploadWithToken(u.body as SignedUploadDTO, 'hello', 'text/plain');
    const [att] = await adminSql<{ id: string }>(
      `insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, mime) values ($1, $2, $3, $4, 'a.txt', 5, 'text/plain') returning id`,
      [ws, tableId, row.id, path],
    );
    const ref = { attachments: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] };
    const live = await patchRow(row, ref);
    expect([live.status, live.body.details.errors.attachments]).toEqual([422, 'File not found']);
    await adminSql(`update public.row_attachments set deleted_at = now() where id = $1`, [att!.id]);
    const gone = await patchRow(row, ref);
    expect([gone.status, gone.body.details.errors.attachments]).toEqual([422, 'File not found']);
  });

  test('a plain row write needs the upload record of this column and row: a stored object nobody issued for the cell is "File not found" (review Low 1)', async () => {
    const row = await createRow({ name: 'L1' });
    const u = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    const path = (u.body as SignedUploadDTO).path;
    await uploadWithToken(u.body as SignedUploadDTO, 'hello', 'text/plain');
    await adminSql(`delete from public.row_file_uploads where workspace_id = $1 and path = $2`, [ws, path]);
    const r = await patchRow(row, { attachments: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] });
    expect([r.status, r.body.details.errors.attachments]).toEqual([422, 'File not found']);
  });

  test('carol without edit action → 403 forbidden; zed (not a workspace member) → 404 not_found', async () => {
    const row = await createRow({ name: 'J' });

    fakeAccess.grant('carol', tableId, { actions: ['view'] }); // no edit
    const noEdit = await uploadUrl('carol', { columnId: fileColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(noEdit.status).toBe(403);
    expect(noEdit.body.code).toBe('forbidden');

    const outsider = await uploadUrl('zed', { columnId: fileColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(outsider.status).toBe(404);
    expect(outsider.body.code).toBe('not_found');
  });

  test('a non-uuidv7 rowId that matches no row → 404 not_found (never treated as "new")', async () => {
    const r = await uploadUrl('bob', { columnId: fileColumnId, rowId: '00000000-0000-4000-8000-000000000000', name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  });

  test('a rowId that is not a uuid at all → 404 not_found (never an uncaught SQL error)', async () => {
    const r = await uploadUrl('bob', { columnId: fileColumnId, rowId: 'not-a-uuid', name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  });

  test('a name over 255 characters → 422 validation_failed', async () => {
    const row = await createRow({ name: 'M' });
    const longName = `${'a'.repeat(252)}.txt`; // 256 chars
    expect(longName.length).toBe(256);
    const r = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: longName, size: 5, mime: 'text/plain' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
  });

  test('a fresh uuidv7 rowId needs create: dave (view/edit/delete only, no create) → 403 forbidden', async () => {
    fakeAccess.grant('dave', tableId, { actions: ['view', 'edit', 'delete'] }); // no create
    const r = await uploadUrl('dave', { columnId: fileColumnId, rowId: uuidv7(), name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('forbidden');
  });

  test('purge_table (Task 9/15) removes the table\'s Storage objects', async () => {
    const row = await createRow({ name: 'K' });
    const u = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    const dto = u.body as SignedUploadDTO;
    await uploadWithToken(dto, 'hello', 'text/plain');
    await patchRow(row, { attachments: [{ path: dto.path, name: 'a.txt', size: 5, mime: 'text/plain' }] });

    const storage = t.app.get(StorageService);
    await expect(storage.objectInfo('table-files', dto.path)).resolves.not.toBeNull();

    expect((await as('bob').post(`/v1/tables/${tableId}/archive`)).status).toBe(200);
    expect((await as('bob').post(`/v1/tables/${tableId}/purge`)).status).toBe(204);
    expect(await runPurgeJobs(t)).toBeGreaterThan(0);

    await expect(storage.objectInfo('table-files', dto.path)).resolves.toBeNull();
  });
});

describe('[rows] file cell download url', () => {
  async function rowWithFile(): Promise<{ row: RowDTO; path: string }> {
    const row = await createRow({ name: 'D' });
    const u = await uploadUrl('bob', { columnId: fileColumnId, rowId: row.id, name: 'd.txt', size: 5, mime: 'text/plain' });
    const dto = u.body as SignedUploadDTO;
    await uploadWithToken(dto, 'hello', 'text/plain');
    const saved = await patchRow(row, { attachments: [{ path: dto.path, name: 'd.txt', size: 5, mime: 'text/plain' }] });
    return { row: saved.body as RowDTO, path: dto.path };
  }
  const download = (user: 'bob' | 'carol' | 'dave' | 'zed', rowId: string, query: Record<string, string>, table = tableId) =>
    as(user).get(`/v1/tables/${table}/rows/${rowId}/files/download-url`).query(query);

  test('a reader gets a short-lived signed url for a file the stored cell holds, and the bytes come back', async () => {
    const { row, path } = await rowWithFile();
    fakeAccess.grant('carol', tableId, { actions: ['view'] });
    const r = await download('carol', row.id, { column: fileColumnId, path });
    expect(r.status).toBe(200);
    expect(Date.parse(r.body.expiresAt)).toBeGreaterThan(Date.now());
    expect(await (await fetch(r.body.url)).text()).toBe('hello');
  });

  test('a path the cell does not hold, a bad column and a missing row are all 404 (no probing of storage)', async () => {
    const { row, path } = await rowWithFile();
    const other = await createRow({ name: 'E' });
    for (const [rowId, q] of [
      [row.id, { column: fileColumnId, path: `${ws}/${tableId}/${row.id}/nope.txt` }],
      [other.id, { column: fileColumnId, path }], // the path belongs to another row's cell
      [row.id, { column: tableId, path }], // not a column of this table
      [uuidv7(), { column: fileColumnId, path }],
      ['not-a-uuid', { column: fileColumnId, path }],
    ] as const) {
      const r = await download('bob', rowId, q);
      expect(r.status).toBe(404);
    }
  });

  test('no view access, another workspace and a non-file column are refused', async () => {
    const { row, path } = await rowWithFile();
    fakeAccess.grant('dave', tableId, { actions: [] });
    expect((await download('dave', row.id, { column: fileColumnId, path })).status).toBe(404);
    expect((await download('zed', row.id, { column: fileColumnId, path })).status).toBeGreaterThanOrEqual(403);
    const nameColumn = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'name'`, [tableId]))[0]!.id;
    expect((await download('bob', row.id, { column: nameColumn, path })).status).toBe(404);
  });

  test('a file removed from the cell is no longer downloadable', async () => {
    const { row, path } = await rowWithFile();
    const cleared = await patchRow(row, { attachments: [] });
    expect(cleared.status).toBe(200);
    expect((await download('bob', row.id, { column: fileColumnId, path })).status).toBe(404);
  });
});
