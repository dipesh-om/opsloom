import { type RowDTO, type SignedUploadDTO, uuidv7 } from '@wb/types';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { ensureBucket, uploadWithToken } from '../support/storage';

// CE-O3: photo_checklist columns (options.checklist, photos per shot, N/A, group verdicts, completeness when
// required). Tag `[rows]`. Same harness as rows_files.int-spec.ts.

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

const CHECKLIST = {
  groups: [
    { id: 'front', title: 'Front & Back', verdict: true, shots: [{ id: 'bumper', label: 'Front bumper' }, { id: 'plate', label: 'Plate', allowNa: false, max: 1 }] },
    { id: 'tools', title: 'Tools & Battery', shots: [{ id: 'jack', label: 'Jack', required: false }] },
  ],
};

let ws: string;
let tableId: string;
let tableOther: string;
let columnId: string;
let otherColumnId: string;

async function setup() {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  const tbl = await makeTable(ws, 'bob', 'inspections', [
    colReq('text', { key: 'name' }),
    colReq('photo_checklist', { key: 'photos', options: { checklist: CHECKLIST } }),
    colReq('photo_checklist', { key: 'photos2', options: { checklist: CHECKLIST } }),
    colReq('file', { key: 'docs' }),
  ]);
  tableId = tbl.id;
  columnId = tbl.columns.find((c) => c.key === 'photos')!.id;
  otherColumnId = tbl.columns.find((c) => c.key === 'photos2')!.id;
  tableOther = (await makeTable(ws, 'bob', 'other', [colReq('text', { key: 'name' })])).id;
}

async function createRow(values: Record<string, unknown>, id?: string) {
  return as('bob').post(`/v1/tables/${tableId}/rows`).send(id === undefined ? { values } : { id, values });
}
async function patchRow(row: { id: string; version: number }, values: Record<string, unknown>) {
  return as('bob').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values, expectedVersion: row.version });
}
async function upload(rowId: string, column: string, name: string, mime = 'image/jpeg', table = tableId): Promise<SignedUploadDTO> {
  const u = await as('bob').post(`/v1/tables/${table}/files/upload-url`).send({ columnId: column, rowId, name, size: 4, mime });
  if (u.status !== 201) throw new Error(`upload-url ${u.status} ${JSON.stringify(u.body)}`);
  await uploadWithToken(u.body as SignedUploadDTO, 'jpeg', mime);
  return u.body as SignedUploadDTO;
}
const ref = (s: SignedUploadDTO, name: string, extra = {}) => ({ path: s.path, name, size: 1, mime: 'image/jpeg', ...extra });

describe('[rows] photo checklist column', () => {
  beforeEach(() => setup());

  test('a column needs a valid checklist; other types refuse one', async () => {
    const add = (body: Record<string, unknown>) => as('bob').post(`/v1/tables/${tableId}/columns`).send(body);
    expect((await add({ key: 'x1', label: 'X', type: 'photo_checklist' })).status).toBe(422);
    expect((await add({ key: 'x2', label: 'X', type: 'photo_checklist', options: { checklist: { groups: [] } } })).status).toBe(422);
    const dupes = { groups: [{ id: 'g', title: 'G', shots: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }] };
    expect((await add({ key: 'x3', label: 'X', type: 'photo_checklist', options: { checklist: dupes } })).status).toBe(422);
    expect((await add({ key: 'x4', label: 'X', type: 'text', options: { checklist: CHECKLIST } })).status).toBe(422);
    expect((await add({ key: 'x5', label: 'X', type: 'photo_checklist', options: { checklist: CHECKLIST } })).status).toBe(201);
  });

  test('photos upload, save with the stored size and mime, and read back', async () => {
    const rowId = uuidv7();
    const s = await upload(rowId, columnId, 'bumper.jpg');
    const r = await createRow({ name: 'A', photos: { shots: { bumper: { photos: [ref(s, 'bumper.jpg', { remark: 'scratch' })] } } } }, rowId);
    expect(r.status).toBe(201);
    expect((r.body as RowDTO).values.photos).toEqual({ shots: { bumper: { photos: [{ path: s.path, name: 'bumper.jpg', size: 4, mime: 'image/jpeg', remark: 'scratch' }] } } });
  });

  test('upload-url refuses non-photo types for a checklist column but not for a file column', async () => {
    const rowId = uuidv7();
    const pdf = { rowId, name: 'a.pdf', size: 4, mime: 'application/pdf' };
    expect((await as('bob').post(`/v1/tables/${tableId}/files/upload-url`).send({ columnId, ...pdf })).status).toBe(415);
    const fileCol = (await as('bob').get(`/v1/tables/${tableId}`)).body.columns.find((c: { key: string }) => c.key === 'docs').id as string;
    expect((await as('bob').post(`/v1/tables/${tableId}/files/upload-url`).send({ columnId: fileCol, ...pdf })).status).toBe(201);
  });

  test('a path issued for another column, another row or another table is refused', async () => {
    const rowId = uuidv7();
    const otherCol = await upload(rowId, otherColumnId, 'x.jpg');
    const bad = await createRow({ name: 'B', photos: { shots: { bumper: { photos: [ref(otherCol, 'x.jpg')] } } } }, rowId);
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain('Photo not found');

    const rowA = await createRow({ name: 'A' });
    const rowB = await createRow({ name: 'B' });
    const onB = await upload((rowB.body as RowDTO).id, columnId, 'b.jpg');
    const cross = await patchRow(rowA.body as RowDTO, { photos: { shots: { bumper: { photos: [ref(onB, 'b.jpg')] } } } });
    expect(cross.status).toBe(422);
    expect((await patchRow(rowA.body as RowDTO, { photos: { shots: { bumper: { photos: [{ path: `${ws}/${tableOther}/${(rowA.body as RowDTO).id}/x.jpg`, name: 'x.jpg', size: 1, mime: 'image/jpeg' }] } } } })).status).toBe(422);
    expect((await patchRow(rowA.body as RowDTO, { photos: { shots: { bumper: { photos: [{ path: `${ws}/${tableId}/${(rowA.body as RowDTO).id}/../x.jpg`, name: 'x.jpg', size: 1, mime: 'image/jpeg' }] } } } })).status).toBe(422);
  });

  test('the same photo cannot be used twice in one cell', async () => {
    const row = (await createRow({ name: 'A' })).body as RowDTO;
    const s = await upload(row.id, columnId, 'a.jpg');
    const r = await patchRow(row, { photos: { shots: { bumper: { photos: [ref(s, 'a.jpg')] }, jack: { photos: [ref(s, 'a.jpg')] } } } });
    expect(r.status).toBe(422);
  });

  test('N/A rules, shot limits and group verdicts are enforced', async () => {
    const row = (await createRow({ name: 'A' })).body as RowDTO;
    const s = await upload(row.id, columnId, 'a.jpg');
    const bad = async (photos: unknown) => (await patchRow(row, { photos })).status;
    expect(await bad({ shots: { plate: { na: true, photos: [] } } })).toBe(422); // allowNa false
    expect(await bad({ shots: { bumper: { na: true, photos: [ref(s, 'a.jpg')] } } })).toBe(422); // N/A with a photo
    expect(await bad({ shots: { nope: { photos: [] } } })).toBe(422);
    expect(await bad({ groups: { tools: { verdict: 'ok' } } })).toBe(422); // no verdict on that group
    expect(await bad({ shots: { bumper: { na: true, photos: [] } }, groups: { front: { verdict: 'ok' } } })).toBe(200);
  });

  test('shot remarks, a verdict on an all-N/A group, and the limits are enforced at the API', async () => {
    const row = (await createRow({ name: 'A' })).body as RowDTO;
    const s = await upload(row.id, columnId, 'a.jpg');
    expect((await patchRow(row, { photos: { shots: { bumper: { na: true, photos: [], remark: 'removed for repair' } }, groups: { front: { verdict: 'not_ok' } } } })).status).toBe(200);
    row.version += 1; // the write above is version +1; a refused write below does not move it
    const s2 = await upload(row.id, columnId, 'b.jpg');
    const over = (await patchRow(row, { photos: { shots: { plate: { photos: [ref(s, 'a.jpg'), ref(s2, 'b.jpg')] } } } })).status;
    expect(over).toBe(422); // over max (1)
    expect((await patchRow(row, { photos: { shots: { bumper: { photos: [ref(s, 'a.jpg', { remark: 'x'.repeat(281) })] } } } })).status).toBe(422);
    expect((await patchRow(row, { photos: { shots: { bumper: { na: true, photos: [], remark: 'x'.repeat(281) } } } })).status).toBe(422);
    const hundredOne = { shots: { bumper: { photos: Array.from({ length: 101 }, (_, i) => ({ path: `${ws}/${tableId}/${row.id}/${i}.jpg`, name: `${i}.jpg`, size: 1, mime: 'image/jpeg' })) } } };
    expect((await patchRow(row, { photos: hundredOne })).status).toBe(422);
  });

  test('the 100-photos-per-cell cap holds across shots (each shot is within its own max)', async () => {
    const shots = Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, label: `Shot ${i}`, max: 10 }));
    const add = await as('bob').post(`/v1/tables/${tableId}/columns`).send({ key: 'big', label: 'Big', type: 'photo_checklist', options: { checklist: { groups: [{ id: 'g', title: 'G', shots }] } } });
    expect(add.status).toBe(201);
    const row = (await createRow({ name: 'A' })).body as RowDTO;
    const photo = (i: number) => ({ path: `${ws}/${tableId}/${row.id}/${i}.jpg`, name: `${i}.jpg`, size: 1, mime: 'image/jpeg' });
    const shotsValue = (n: number) => Object.fromEntries(shots.map((s, si) => [s.id, { photos: Array.from({ length: Math.min(10, Math.max(0, n - si * 10)) }, (_, k) => photo(si * 10 + k)) }]).filter(([, v]) => (v as { photos: unknown[] }).photos.length > 0));
    const r = await patchRow(row, { big: { shots: shotsValue(101) } });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('At most 100 photos in all');
  });

  test('bulk update: the photo of one row cannot be written onto another', async () => {
    const a = (await createRow({ name: 'A' })).body as RowDTO;
    const b = (await createRow({ name: 'B' })).body as RowDTO;
    const s = await upload(a.id, columnId, 'a.jpg');
    const r = await as('bob').patch(`/v1/tables/${tableId}/rows`).send({ rowIds: [a.id, b.id], values: { photos: { shots: { bumper: { photos: [ref(s, 'a.jpg')] } } } } });
    expect(r.status).toBe(200);
    expect(r.body.updated).toEqual([a.id]);
    expect(r.body.failed).toEqual([{ rowId: b.id, code: expect.any(String), message: expect.any(String) }]);
  });

  test('required is refused for now: on add, and on an existing column with complete, partial or no rows', async () => {
    const add = await as('bob').post(`/v1/tables/${tableId}/columns`).send({ key: 'req', label: 'Req', type: 'photo_checklist', required: true, options: { checklist: CHECKLIST } });
    expect(add.status).toBe(422);
    expect(add.body.details?.reason).toBe('checklist_required_unsupported');
    const row = (await createRow({ name: 'A' })).body as RowDTO;
    const s = await upload(row.id, columnId, 'a.jpg');
    await patchRow(row, { photos: { shots: { bumper: { photos: [ref(s, 'a.jpg')] } } } }); // partial
    for (const dryRun of [false, true]) {
      const r = await as('bob').put(`/v1/columns/${columnId}/required`).send({ value: true, dryRun });
      expect(r.status).toBe(422);
      expect(r.body.details?.reason).toBe('checklist_required_unsupported');
    }
    expect((await as('bob').put(`/v1/columns/${columnId}/required`).send({ value: false })).status).toBe(200);
  });

  test('a checklist photo cannot become a row attachment', async () => {
    const row = (await createRow({ name: 'A' })).body as RowDTO;
    const s = await upload(row.id, columnId, 'a.jpg');
    expect((await patchRow(row, { photos: { shots: { bumper: { photos: [ref(s, 'a.jpg')] } } } })).status).toBe(200);
    const att = await as('bob').post(`/v1/tables/${tableId}/rows/${row.id}/attachments`).send({ path: s.path, name: 'a.jpg', size: 4, mime: 'image/jpeg' });
    expect(att.status).toBe(409);
  });

  test('download-url serves a photo the stored cell holds and nothing else', async () => {
    const rowId = uuidv7();
    const a = await upload(rowId, columnId, 'a.jpg');
    const stray = await upload(rowId, columnId, 'stray.jpg');
    expect((await createRow({ name: 'A', photos: { shots: { bumper: { photos: [ref(a, 'a.jpg')] } } } }, rowId)).status).toBe(201);
    const get = (path: string) => as('bob').get(`/v1/tables/${tableId}/rows/${rowId}/files/download-url`).query({ column: columnId, path });
    expect((await get(a.path)).status).toBe(200);
    expect((await get(stray.path)).status).toBe(404);
  });
});
