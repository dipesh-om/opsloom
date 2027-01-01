// CE-I4 OCR-3b: `ocr.extract_odometer` end to end against the OCR mock: the stored photo goes as BYTES (multipart), the answer is a
// suggestion only, and a photo is sent only for a row the caller may view and that row's own upload record.
import { type SignedUploadDTO, uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';
import { ensureBucket, uploadWithToken } from '../support/storage';

jest.setTimeout(60_000);

const KEY = 'inv_Abcdefgh12345678';

describe('[integrations] ocr.extract_odometer', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let tableId: string;
  let fileColumnId: string;
  let op: string;

  beforeAll(async () => {
    await ensureBucket('table-files', 26_214_400);
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', OCR_API_BASE: mocks.url } });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const tbl = await makeTable(ws, 'alice', 'trips', [colReq('text', { key: 'name' }), colReq('file', { key: 'photo' })]);
    tableId = tbl.id;
    fileColumnId = tbl.columns.find((c) => c.key === 'photo')!.id;
    const inst = await as('alice').post(`/v1/workspaces/${ws}/vendors/connectors`).send({ provider: 'ocr', environment: 'sandbox', name: 'OCR', secret: KEY });
    expect(inst.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [inst.body.id]);
    op = `${c.key}.extract_odometer`;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });
  beforeEach(async () => {
    await mocks.reset();
    await fetch(`${mocks.url}/api/odometer/_admin/reset`, { method: 'POST' });
  });

  /** A row with one uploaded photo whose bytes carry the mock's marker. */
  async function rowWithPhoto(marker: string): Promise<{ rowId: string; ref: { path: string; name: string; size: number; mime: string } }> {
    const rowId = uuidv7();
    const u = await as('alice').post(`/v1/tables/${tableId}/files/upload-url`).send({ columnId: fileColumnId, rowId, name: 'odo.png', size: marker.length, mime: 'image/png' });
    expect(u.status).toBe(201);
    const dto = u.body as SignedUploadDTO;
    await uploadWithToken(dto, marker, 'image/png');
    const ref = { path: dto.path, name: 'odo.png', size: marker.length, mime: 'image/png' };
    const created = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ id: rowId, values: { name: 'T', photo: [ref] } });
    expect(created.status).toBe(201);
    return { rowId, ref };
  }
  const exec = (user: 'alice' | 'bob', rowRef: { table_id: string; row_id: string } | undefined, inputs: Record<string, unknown>) =>
    as(user).post('/v1/integrations/execute').send({ workspace_id: ws, operation: op, inputs, row_ref: rowRef });
  const calls = async () => ((await (await fetch(`${mocks.url}/api/odometer/_admin/calls`)).json()) as { items: { bytes: number; contentType: string; lastKnownKm: number | null }[] }).items;

  test('reads the photo bytes, answers a suggestion, writes nothing, and keeps the path out of the ledger', async () => {
    const { rowId, ref } = await rowWithPhoto('ODO=45120 CONF=0.95');
    const res = await exec('alice', { table_id: tableId, row_id: rowId }, { image: [ref], lastKnownKm: 45000 });
    expect([res.status, res.body.ok, res.body.output]).toEqual([200, true, { odometer_km: 45120, confidence: 0.95, needsReview: false }]);
    expect(await calls()).toEqual([{ bytes: 'ODO=45120 CONF=0.95'.length, contentType: 'image/png', lastKnownKm: 45000 }]);
    const back = await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`);
    expect([back.status, back.body.row.version, back.body.row.values.name, back.body.row.values.photo]).toEqual([200, 1, 'T', [ref]]);
    const ledger = await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where workspace_id = $1 and (inputs::text like $2 or coalesce(error,'') like $2)`, [ws, `%${ref.path}%`]);
    expect(ledger[0].n).toBe(0);
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  test('a low-confidence or unreadable photo is flagged for review, never confident', async () => {
    const low = await rowWithPhoto('ODO=100 CONF=0.3');
    expect((await exec('alice', { table_id: tableId, row_id: low.rowId }, { image: low.ref })).body.output).toMatchObject({ odometer_km: 100, needsReview: true });
    const none = await rowWithPhoto('no marker here');
    expect((await exec('alice', { table_id: tableId, row_id: none.rowId }, { image: [none.ref] })).body.output).toEqual({ odometer_km: null, confidence: 0.1, needsReview: true });
  });

  test("another row's photo is refused with the same not_found and nothing leaves the server", async () => {
    const a = await rowWithPhoto('ODO=1 CONF=0.9');
    const b = await rowWithPhoto('ODO=2 CONF=0.9');
    const res = await exec('alice', { table_id: tableId, row_id: a.rowId }, { image: [b.ref] });
    expect([res.status, res.body.code]).toEqual([404, 'not_found']);
    expect(await calls()).toEqual([]);
  });

  test('a call with no row, a made-up path, or a reader who may not see the row is refused the same way', async () => {
    const a = await rowWithPhoto('ODO=1 CONF=0.9');
    await setGrant(ws, tableId, 'member', ['create']); // members may add rows here but not view them
    const ghost = { ...a.ref, path: `${ws}/${tableId}/${a.rowId}/01a1392f-fea9-7bc7-85f9-46158bc40682-odo.png` };
    for (const [i, res] of [
      await exec('alice', undefined, { image: [a.ref] }),
      await exec('alice', { table_id: tableId, row_id: a.rowId }, { image: [ghost] }),
      await exec('alice', { table_id: tableId, row_id: a.rowId }, { image: [{ ...a.ref, path: `../${a.ref.path}` }] }),
      await exec('bob', { table_id: tableId, row_id: a.rowId }, { image: [a.ref] }),
    ].entries()) {
      expect([i, res.status, res.body.code]).toEqual([i, 404, 'not_found']);
    }
    expect(await calls()).toEqual([]);
  });

  test("a photo the row's stored cell no longer holds is refused, even though its upload record and object remain", async () => {
    const a = await rowWithPhoto('ODO=1 CONF=0.9');
    const now = await as('alice').get(`/v1/tables/${tableId}/rows/${a.rowId}`);
    const cleared = await as('alice').patch(`/v1/tables/${tableId}/rows/${a.rowId}`).send({ values: { photo: null }, expectedVersion: now.body.row.version });
    expect(cleared.status).toBe(200);
    const res = await exec('alice', { table_id: tableId, row_id: a.rowId }, { image: [a.ref] });
    expect([res.status, res.body.code]).toEqual([404, 'not_found']);
    expect(await calls()).toEqual([]);
  });

  test('a reader who may view the row but not the photo column is refused', async () => {
    const hiddenTable = await makeTable(ws, 'alice', 'secret_trips', [colReq('text', { key: 'name' }), colReq('file', { key: 'photo' })]);
    const col = hiddenTable.columns.find((c) => c.key === 'photo')!.id;
    const rowId = uuidv7();
    const u = await as('alice').post(`/v1/tables/${hiddenTable.id}/files/upload-url`).send({ columnId: col, rowId, name: 'odo.png', size: 9, mime: 'image/png' });
    const dto = u.body as SignedUploadDTO;
    await uploadWithToken(dto, 'ODO=7 CONF=0.9', 'image/png');
    const ref = { path: dto.path, name: 'odo.png', size: 14, mime: 'image/png' };
    expect((await as('alice').post(`/v1/tables/${hiddenTable.id}/rows`).send({ id: rowId, values: { name: 'S', photo: [ref] } })).status).toBe(201);
    await setGrant(ws, hiddenTable.id, 'member', ['view']);
    const rowRef = { table_id: hiddenTable.id, row_id: rowId };
    expect((await exec('alice', rowRef, { image: [ref] })).body.ok).toBe(true); // control: the owner can
    await setColumnLevel(ws, hiddenTable.id, 'photo', 'member', 'hidden');
    const res = await exec('bob', rowRef, { image: [ref] });
    expect([res.status, res.body.code]).toEqual([404, 'not_found']);
    expect(await calls()).toHaveLength(1); // only the control call reached the service
  });

  test("another workspace's real, held photo is refused (real database, not a stub)", async () => {
    const other = (await makeWorkspace('carol', {})).id;
    const tbl = await makeTable(other, 'carol', 'theirs', [colReq('text', { key: 'name' }), colReq('file', { key: 'photo' })]);
    const rowId = uuidv7();
    const u = await as('carol').post(`/v1/tables/${tbl.id}/files/upload-url`).send({ columnId: tbl.columns.find((c) => c.key === 'photo')!.id, rowId, name: 'odo.png', size: 9, mime: 'image/png' });
    const dto = u.body as SignedUploadDTO;
    await uploadWithToken(dto, 'ODO=9 CONF=0.9', 'image/png');
    const ref = { path: dto.path, name: 'odo.png', size: 14, mime: 'image/png' };
    expect((await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ id: rowId, values: { name: 'T', photo: [ref] } })).status).toBe(201);
    const mine = await rowWithPhoto('ODO=1 CONF=0.9');
    // their row id under my row_ref, and their path with my row: both are not found
    for (const res of [await exec('alice', { table_id: tableId, row_id: mine.rowId }, { image: [ref] }), await exec('alice', { table_id: tbl.id, row_id: rowId }, { image: [ref] })]) {
      expect([res.status, res.body.code]).toEqual([404, 'not_found']);
    }
    expect(await calls()).toEqual([]);
  });

  test('bad inputs are refused before anything is read: two photos, an unknown field, a negative km', async () => {
    const a = await rowWithPhoto('ODO=1 CONF=0.9');
    const row = { table_id: tableId, row_id: a.rowId };
    expect((await exec('alice', row, { image: [a.ref, a.ref] })).status).toBe(422);
    expect((await exec('alice', row, { image: [a.ref], url: 'https://x.test/a.jpg' })).status).toBe(422);
    expect((await exec('alice', row, { image: [a.ref], lastKnownKm: -1 })).status).toBe(422);
    expect(await calls()).toEqual([]);
  });
});
