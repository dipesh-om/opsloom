import { FILE_LIMITS, type FileRef, type RowDTO, type SignedUploadDTO, uuidv7 } from '@wb/types';
import { StorageService } from '../../src/common/storage/storage.service';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, dataSchemaOf } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { adminSql } from '../support/db';
import { as } from '../support/http';
import { runPurgeJobs } from '../support/jobs';
import { ensureBucket, objectCountUnder, putTestObject, uploadWithToken } from '../support/storage';

// CE-M5b (docs/architecture/design/ce-m5b-attach-existing-file.md): attach a file another cell holds, by server-side COPY into the target
// row's folder. Every refusal of the source side is one 404 (nothing to probe). Tags `[security]` `[rows]`.

jest.setTimeout(90_000);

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
let src: { id: string; fileCol: string };
let dst: { id: string; fileCol: string; plainCol: string };

beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member' })).id;
  const a = await makeTable(ws, 'bob', 'sources', [colReq('text', { key: 'name' }), colReq('file', { key: 'docs' })]);
  src = { id: a.id, fileCol: a.columns.find((c) => c.key === 'docs')!.id };
  const b = await makeTable(ws, 'bob', 'targets', [colReq('text', { key: 'name' }), colReq('file', { key: 'docs' })]);
  dst = { id: b.id, fileCol: b.columns.find((c) => c.key === 'docs')!.id, plainCol: b.columns.find((c) => c.key === 'name')!.id };
});

async function createRow(tableId: string, values: Record<string, unknown>): Promise<RowDTO> {
  const r = await as('bob').post(`/v1/tables/${tableId}/rows`).send({ values });
  if (r.status !== 201) throw new Error(`createRow failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as RowDTO;
}

/** A source row whose file cell holds `content` as `name`. */
async function sourceRow(content = 'hello', name = 'a.txt', mime = 'text/plain'): Promise<{ row: RowDTO; path: string }> {
  const row = await createRow(src.id, { name: 'S' });
  const u = await as('bob').post(`/v1/tables/${src.id}/files/upload-url`).send({ columnId: src.fileCol, rowId: row.id, name, size: content.length, mime });
  const dto = u.body as SignedUploadDTO;
  await uploadWithToken(dto, content, mime);
  const saved = await as('bob').patch(`/v1/tables/${src.id}/rows/${row.id}`).send({ values: { docs: [{ path: dto.path, name, size: content.length, mime }] }, expectedVersion: row.version });
  if (saved.status !== 200) throw new Error(`save failed: ${saved.status} ${JSON.stringify(saved.body)}`);
  return { row: saved.body as RowDTO, path: dto.path };
}

const attach = (user: 'bob' | 'carol' | 'dave' | 'zed', body: Record<string, unknown>, table = dst.id) => as(user).post(`/v1/tables/${table}/files/attach`).send(body);
const body = (s: { rowId: string; path: string }, over: Record<string, unknown> = {}) => ({
  columnId: dst.fileCol,
  rowId: uuidv7(),
  source: { tableId: src.id, rowId: s.rowId, columnId: src.fileCol, path: s.path },
  ...over,
});
const objects = () => t.app.get(StorageService);
const auditRows = (action: string) => adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and action = $2`, [ws, action]);

describe('[rows] attach an existing file (copy)', () => {
  test('the copy sits in the target row folder, keeps bytes and type, is written to the cell and downloads; the source is unchanged', async () => {
    const s = await sourceRow('hello', 'cert.txt');
    const target = uuidv7();
    const r = await attach('bob', body({ rowId: s.row.id, path: s.path }, { rowId: target }));
    expect(r.status).toBe(201);
    const ref = r.body as FileRef;
    expect(ref.path).not.toBe(s.path);
    expect(ref.path.startsWith(`${ws}/${dst.id}/${target}/`)).toBe(true);
    expect(ref).toMatchObject({ name: 'cert.txt', size: 5, mime: 'text/plain' });

    const created = await as('bob').post(`/v1/tables/${dst.id}/rows`).send({ id: target, values: { name: 'T', docs: [ref] } });
    expect(created.status).toBe(201);
    const dl = await as('bob').get(`/v1/tables/${dst.id}/rows/${target}/files/download-url`).query({ column: dst.fileCol, path: ref.path });
    expect(dl.status).toBe(200);
    expect(await (await fetch(dl.body.url)).text()).toBe('hello');

    const srcAfter = await as('bob').get(`/v1/tables/${src.id}/rows/${s.row.id}`);
    expect(srcAfter.body.row.values.docs).toEqual([{ path: s.path, name: 'cert.txt', size: 5, mime: 'text/plain' }]);
  });

  test('an existing target row works the same way', async () => {
    const s = await sourceRow();
    const row = await createRow(dst.id, { name: 'E' });
    const r = await attach('bob', body({ rowId: s.row.id, path: s.path }, { rowId: row.id }));
    expect(r.status).toBe(201);
    const saved = await as('bob').patch(`/v1/tables/${dst.id}/rows/${row.id}`).send({ values: { docs: [r.body] }, expectedVersion: row.version });
    expect(saved.status).toBe(200);
  });

  test('two attaches of one source are two independent objects', async () => {
    const s = await sourceRow();
    const a = (await attach('bob', body({ rowId: s.row.id, path: s.path }))).body as FileRef;
    const b = (await attach('bob', body({ rowId: s.row.id, path: s.path }))).body as FileRef;
    expect(a.path).not.toBe(b.path);
  });

  test('deleting the holder of the source does not delete the copy, and the reverse', async () => {
    const s = await sourceRow('keep me');
    const target = uuidv7();
    const ref = (await attach('bob', body({ rowId: s.row.id, path: s.path }, { rowId: target }))).body as FileRef;
    expect((await as('bob').post(`/v1/tables/${dst.id}/rows`).send({ id: target, values: { name: 'T', docs: [ref] } })).status).toBe(201);

    // the source table is purged (every object under it goes)
    expect((await as('bob').post(`/v1/tables/${src.id}/archive`)).status).toBe(200);
    expect((await as('bob').post(`/v1/tables/${src.id}/purge`)).status).toBe(204);
    await runPurgeJobs(t);
    await expect(objects().objectInfo('table-files', s.path)).resolves.toBeNull();
    await expect(objects().objectInfo('table-files', ref.path)).resolves.toMatchObject({ size: 7 });
    const dl = await as('bob').get(`/v1/tables/${dst.id}/rows/${target}/files/download-url`).query({ column: dst.fileCol, path: ref.path });
    expect(await (await fetch(dl.body.url)).text()).toBe('keep me');
  });

  test('clearing the target cell leaves the source file', async () => {
    const s = await sourceRow();
    const row = await createRow(dst.id, { name: 'E' });
    const ref = (await attach('bob', body({ rowId: s.row.id, path: s.path }, { rowId: row.id }))).body as FileRef;
    const saved = await as('bob').patch(`/v1/tables/${dst.id}/rows/${row.id}`).send({ values: { docs: [ref] }, expectedVersion: row.version });
    await as('bob').patch(`/v1/tables/${dst.id}/rows/${row.id}`).send({ values: { docs: [] }, expectedVersion: saved.body.version });
    await expect(objects().objectInfo('table-files', s.path)).resolves.not.toBeNull();
  });

  test('the copy is issued for the target row and column only: another row cannot hold it', async () => {
    const s = await sourceRow();
    const ref = (await attach('bob', body({ rowId: s.row.id, path: s.path }))).body as FileRef;
    const other = await createRow(dst.id, { name: 'O' });
    const r = await as('bob').patch(`/v1/tables/${dst.id}/rows/${other.id}`).send({ values: { docs: [ref] }, expectedVersion: other.version });
    expect(r.status).toBeGreaterThanOrEqual(400);
  });
});

describe('[security] attach: the source side is one 404', () => {
  test('a path the source cell does not hold, another row\'s path, another column, a missing row or table', async () => {
    const s = await sourceRow();
    const s2 = await sourceRow('other', 'b.txt');
    const plainSrcCol = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'name'`, [src.id]))[0]!.id;
    for (const source of [
      { tableId: src.id, rowId: s.row.id, columnId: src.fileCol, path: `${ws}/${src.id}/${s.row.id}/nope.txt` },
      { tableId: src.id, rowId: s.row.id, columnId: src.fileCol, path: s2.path }, // held by another row
      { tableId: src.id, rowId: s.row.id, columnId: plainSrcCol, path: s.path }, // not a file column
      { tableId: src.id, rowId: uuidv7(), columnId: src.fileCol, path: s.path },
      { tableId: uuidv7(), rowId: s.row.id, columnId: src.fileCol, path: s.path },
      { tableId: src.id, rowId: s.row.id, columnId: src.fileCol, path: `${s.path}/../${s.row.id}/x` },
    ]) {
      const r = await attach('bob', { columnId: dst.fileCol, rowId: uuidv7(), source });
      expect(r.status).toBe(404);
    }
  });

  test('a source row outside the reader\'s view scope, no view on the source table, a hidden column', async () => {
    const s = await sourceRow();
    fakeAccess.grant('carol', src.id, { actions: ['view'], rowPredicate: { view: { sql: '"r"."id" <> $1', params: [s.row.id] } } });
    expect((await attach('carol', body({ rowId: s.row.id, path: s.path }))).status).toBe(404);
    fakeAccess.grant('carol', src.id, { actions: [] });
    expect((await attach('carol', body({ rowId: s.row.id, path: s.path }))).status).toBe(404);
    fakeAccess.grant('carol', src.id, { actions: ['view'], columns: { docs: 'hidden' } });
    expect((await attach('carol', body({ rowId: s.row.id, path: s.path }))).status).toBe(404);
    // the same call with the source readable works (the target is carol's own to write)
    fakeAccess.reset();
    expect((await attach('carol', body({ rowId: s.row.id, path: s.path }))).status).toBe(201);
  });

  test('another workspace\'s table or path is refused and nothing is copied', async () => {
    const s = await sourceRow();
    const zws = (await makeWorkspace('zed', {})).id;
    const zt = await makeTable(zws, 'zed', 'mine', [colReq('file', { key: 'docs' })]);
    const zcol = zt.columns.find((c) => c.key === 'docs')!.id;
    const before = await adminSql<{ n: number }>(`select count(*)::int n from row_file_uploads where workspace_id = $1`, [zws]);
    const r = await attach('zed', { columnId: zcol, rowId: uuidv7(), source: { tableId: src.id, rowId: s.row.id, columnId: src.fileCol, path: s.path } }, zt.id);
    expect(r.status).toBe(404);
    const after = await adminSql<{ n: number }>(`select count(*)::int n from row_file_uploads where workspace_id = $1`, [zws]);
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  test('zed cannot name a table of this workspace as the target either', async () => {
    const s = await sourceRow();
    await makeWorkspace('zed', {});
    expect((await attach('zed', body({ rowId: s.row.id, path: s.path }))).status).toBeGreaterThanOrEqual(403);
  });
});

describe('[security] attach: the target side is refused as upload-url refuses it', () => {
  test('no edit on an existing target row, no create for a fresh id, outside edit scope, a read-only column', async () => {
    const s = await sourceRow();
    const row = await createRow(dst.id, { name: 'E' });
    fakeAccess.grant('carol', dst.id, { actions: ['view'] });
    expect((await attach('carol', body({ rowId: s.row.id, path: s.path }, { rowId: row.id }))).status).toBe(403);
    fakeAccess.grant('dave', dst.id, { actions: ['view', 'edit', 'delete'] });
    expect((await attach('dave', body({ rowId: s.row.id, path: s.path }))).status).toBe(403);
    fakeAccess.grant('carol', dst.id, { actions: ['view', 'edit'], rowPredicate: { view: null, edit: { sql: '"r"."id" <> $1', params: [row.id] } } });
    expect((await attach('carol', body({ rowId: s.row.id, path: s.path }, { rowId: row.id }))).status).toBe(403);
  });

  test('a non-file column, an archived table, a malformed or non-fresh target row id', async () => {
    const s = await sourceRow();
    expect((await attach('bob', body({ rowId: s.row.id, path: s.path }, { columnId: dst.plainCol }))).status).toBe(422);
    expect((await attach('bob', body({ rowId: s.row.id, path: s.path }, { rowId: 'not-a-uuid' }))).status).toBe(404);
    expect((await attach('bob', body({ rowId: s.row.id, path: s.path }, { rowId: '00000000-0000-4000-8000-000000000000' }))).status).toBe(404);
    expect((await as('bob').post(`/v1/tables/${dst.id}/archive`)).status).toBe(200);
    expect((await attach('bob', body({ rowId: s.row.id, path: s.path }))).status).toBe(409);
  });
});

describe('[security] attach: limits come from storage, not the caller', () => {
  test('a caller-supplied size or type is rejected by the schema (the size cap and type rule are unit-tested in file-attach.spec.ts)', async () => {
    const s = await sourceRow();
    const extra = await attach('bob', { ...body({ rowId: s.row.id, path: s.path }), size: 1, mime: 'text/html' });
    expect(extra.status).toBe(422);
  });
});

describe('[security] attach: audit', () => {
  test('one entry per attach with ids and size, and no path or name', async () => {
    const s = await sourceRow('hello', 'secret-name.txt');
    const target = uuidv7();
    const ref = (await attach('bob', body({ rowId: s.row.id, path: s.path }, { rowId: target }))).body as FileRef;
    const rows = await auditRows('file.attach');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.data).toMatchObject({ sourceTableId: src.id, sourceRowId: s.row.id, sourceColumnId: src.fileCol, targetTableId: dst.id, targetRowId: target, targetColumnId: dst.fileCol, size: 5 });
    const text = JSON.stringify(rows[0]!.data);
    expect(text).not.toContain('secret-name');
    expect(text).not.toContain(ref.path);
    expect(text).not.toContain(s.path);
  });

  test('a refused attach writes no entry and copies nothing', async () => {
    const s = await sourceRow();
    fakeAccess.grant('carol', src.id, { actions: [] });
    await attach('carol', body({ rowId: s.row.id, path: s.path }));
    expect(await auditRows('file.attach')).toHaveLength(0);
  });
});

/** An object placed straight into a source row's folder and held by its stored cell (what upload-url would refuse: too big, blocked type). */
async function plantedSource(name: string, bytes: Buffer, mime: string): Promise<{ rowId: string; path: string }> {
  const row = await createRow(src.id, { name: 'P' });
  const path = `${ws}/${src.id}/${row.id}/${name}`;
  await putTestObject('table-files', path, bytes, mime);
  const [t] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [src.id]);
  await adminSql(`update ${dataSchemaOf(ws)}."${t!.physical_name}" set "docs" = $1::jsonb where id = $2`, [JSON.stringify([{ path, name, size: bytes.length, mime }]), row.id]);
  return { rowId: row.id, path };
}
const dstFolder = () => `${ws}/${dst.id}/`;

describe('[security] attach: follow-ups of the review of #371', () => {
  test('a read-only target column refuses (column_read_only) and copies nothing', async () => {
    const s = await sourceRow();
    const row = await createRow(dst.id, { name: 'E' });
    await setColumnLevel(ws, dst.id, 'docs', 'member', 'read');
    const r = await attach('carol', body({ rowId: s.row.id, path: s.path }, { rowId: row.id }));
    expect([r.status, r.body.code]).toEqual([403, 'column_read_only']);
    expect(objectCountUnder('table-files', dstFolder())).toBe(0);
  });

  test('an over-size source is 413 file_too_large and a blocked type is 415, each copying nothing', async () => {
    const big = await plantedSource('big.txt', Buffer.alloc(FILE_LIMITS.maxBytes + 1, 97), 'text/plain');
    const r1 = await attach('bob', body({ rowId: big.rowId, path: big.path }));
    expect([r1.status, r1.body.code]).toEqual([413, 'file_too_large']);
    const html = await plantedSource('x.html', Buffer.from('<b>x</b>'), 'text/html');
    const r2 = await attach('bob', body({ rowId: html.rowId, path: html.path }));
    expect([r2.status, r2.body.code]).toEqual([415, 'mime_not_allowed']);
    expect(objectCountUnder('table-files', dstFolder())).toBe(0);
  });

  test('a photo checklist target takes a photo and refuses a text file', async () => {
    const pt = await makeTable(ws, 'bob', 'shots', [colReq('photo_checklist', { key: 'photos' })]);
    const col = pt.columns.find((c) => c.key === 'photos')!.id;
    const png = await sourceRow('x', 'a.png', 'image/png');
    const txt = await sourceRow();
    const into = (s: { row: RowDTO; path: string }) => attach('bob', { columnId: col, rowId: uuidv7(), source: { tableId: src.id, rowId: s.row.id, columnId: src.fileCol, path: s.path } }, pt.id);
    expect((await into(png)).status).toBe(201);
    expect((await into(txt)).status).toBe(415);
  });

  test('a refused attach leaves the target folder empty', async () => {
    const s = await sourceRow();
    fakeAccess.grant('carol', src.id, { actions: [] });
    expect((await attach('carol', body({ rowId: s.row.id, path: s.path }))).status).toBe(404);
    expect(objectCountUnder('table-files', dstFolder())).toBe(0);
  });

  test('an upper-case table id works: the ref is the canonical path and the row write accepts it', async () => {
    const s = await sourceRow();
    const target = uuidv7();
    const r = await as('bob').post(`/v1/tables/${dst.id.toUpperCase()}/files/attach`).send(body({ rowId: s.row.id, path: s.path }, { rowId: target }));
    expect(r.status).toBe(201);
    expect((r.body as FileRef).path.startsWith(`${ws}/${dst.id}/${target}/`)).toBe(true);
    expect((await as('bob').post(`/v1/tables/${dst.id}/rows`).send({ id: target, values: { name: 'U', docs: [r.body] } })).status).toBe(201);
  });

  test('a failure after the copy removes the copied object and answers an error', async () => {
    const s = await sourceRow();
    await adminSql(`create or replace function public.wb_test_fail_attach_audit() returns trigger language plpgsql as $$ begin if new.action = 'file.attach' then raise exception 'attach audit failed'; end if; return new; end $$`);
    await adminSql(`create trigger wb_test_fail_attach_audit before insert on public.audit_log for each row execute function public.wb_test_fail_attach_audit()`);
    try {
      const r = await attach('bob', body({ rowId: s.row.id, path: s.path }));
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(objectCountUnder('table-files', dstFolder())).toBe(0);
    } finally {
      await adminSql(`drop trigger if exists wb_test_fail_attach_audit on public.audit_log`);
      await adminSql(`drop function if exists public.wb_test_fail_attach_audit()`);
    }
  });

  test('a source object that vanished is 404, not 500', async () => {
    const s = await sourceRow();
    await t.app.get(StorageService).remove('table-files', [s.path]);
    expect((await attach('bob', body({ rowId: s.row.id, path: s.path }))).status).toBe(404);
  });

  test('an archived source table is still a valid source', async () => {
    const s = await sourceRow();
    expect((await as('bob').post(`/v1/tables/${src.id}/archive`)).status).toBe(200);
    expect((await attach('bob', body({ rowId: s.row.id, path: s.path }))).status).toBe(201);
  });
});
