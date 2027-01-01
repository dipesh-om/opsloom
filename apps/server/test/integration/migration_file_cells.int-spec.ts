import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { relOf } from '../support/physical';
import { ensureBucket, putTestObject } from '../support/storage';

// CE-M5 (docs/architecture/design/ce-m5-attach-storage-object.md): a migration write may attach an object that is already in the row's folder
// in `table-files`, with no upload-url issuance. Every other check of a file cell stays. Tags `[security]`, `[rows]`.

jest.setTimeout(90_000);

let t: TestApp;
beforeAll(async () => {
  await ensureBucket('table-files', 26_214_400);
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const CHECKLIST = { groups: [{ id: 'front', title: 'Front', shots: [{ id: 'bumper', label: 'Front bumper' }] }] };

let ws: string;
let tableId: string;
let tableOther: string;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  tableId = (
    await makeTable(ws, 'alice', `mf_${uuidv7().slice(-8)}`, [
      colReq('text', { key: 'name' }),
      colReq('file', { key: 'docs' }),
      colReq('photo_checklist', { key: 'photos', options: { checklist: CHECKLIST } }),
    ])
  ).id;
  tableOther = (await makeTable(ws, 'alice', `mo_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
});

const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
type Item = { id: string; values: Record<string, unknown> };

async function ready(): Promise<{ key: string; keyId: string; batchId: string }> {
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  expect(k.status).toBe(201);
  const key = (k.body as { key: string }).key;
  const b = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId, source: 'legacy-a' });
  expect(b.status).toBe(201);
  return { key, keyId: (k.body as { id: string }).id, batchId: (b.body as { id: string }).id };
}
const put = (key: string, batchId: string, rows: Item[]) => http().post(`${base()}/batches/${batchId}/rows`).set(bearer(key)).send({ rows });
const errorsOf = (b: { details?: { errors?: Record<string, string> }; error?: { details?: { errors?: Record<string, string> } } }) => b.details?.errors ?? b.error?.details?.errors;
const rowCount = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int n from ${await relOf(adminSql, tableId)}`))[0]!.n;
const folder = (rowId: string, table = tableId, workspace = ws) => `${workspace}/${table}/${rowId}`;
const cell = async (rowId: string, col: string): Promise<unknown> =>
  (await adminSql<Record<string, unknown>>(`select * from ${await relOf(adminSql, tableId)} where id = $1`, [rowId]))[0]![col];
const colName = async (key: string): Promise<string> =>
  (await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [tableId, key]))[0]!.physical_name;

describe('[rows] [security] migration file cells (CE-M5)', () => {
  test('an object already in the row folder is attached with no upload-url call; size and mime come from storage', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/old-1-a.txt`;
    await putTestObject('table-files', path, 'hello', 'text/plain');
    const r = await put(key, batchId, [{ id, values: { name: 'a', docs: [{ path, name: 'a.txt', size: 999, mime: 'text/html' }] } }]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ inserted: 1, updated: 0, unchanged: 0 });
    expect(await cell(id, await colName('docs'))).toEqual([{ path, name: 'a.txt', size: 5, mime: 'text/plain' }]);
    // recorded like an upload-url path, so it stays a file cell's object after the cell lets go of it
    expect(await adminSql(`select 1 from public.row_file_uploads where workspace_id = $1 and path = $2 and row_id = $3`, [ws, path, id])).toHaveLength(1);
  });

  test('a re-run with the same ref is unchanged', async () => {
    const { key, keyId, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/old-1-a.txt`;
    await putTestObject('table-files', path, 'hello', 'text/plain');
    const item = { id, values: { name: 'a', docs: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] } };
    expect((await put(key, batchId, [item])).body).toEqual({ inserted: 1, updated: 0, unchanged: 0 });
    expect((await put(key, batchId, [item])).body).toEqual({ inserted: 0, updated: 0, unchanged: 1 });
  });

  test('a photo checklist shot takes the same attach', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/old-1-bumper.jpg`;
    await putTestObject('table-files', path, 'jpeg', 'image/jpeg');
    const r = await put(key, batchId, [{ id, values: { name: 'p', photos: { shots: { bumper: { photos: [{ path, name: 'bumper.jpg', size: 1, mime: 'image/jpeg' }] } } } } }]);
    expect(r.status).toBe(200);
    expect(await cell(id, await colName('photos'))).toEqual({ shots: { bumper: { photos: [{ path, name: 'bumper.jpg', size: 4, mime: 'image/jpeg' }] } } });
  });

  test('another row, table or workspace folder, a traversal and a missing object are refused with one message, and nothing is written', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const otherWs = (await makeWorkspace('alice')).id;
    const cases: string[] = [
      `${folder(uuidv7())}/x.txt`, // another row's folder
      `${folder(id, tableOther)}/x.txt`, // another table
      `${folder(id, tableId, otherWs)}/x.txt`, // another workspace
      `${folder(id)}/../${uuidv7()}/x.txt`, // traversal
      `${folder(id)}/never-uploaded.txt`, // no such object
    ];
    for (const p of cases.slice(0, 4)) await putTestObject('table-files', p.includes('..') ? `${folder(id)}/x.txt` : p, 'hello', 'text/plain');
    const before = await rowCount();
    for (const path of cases) {
      const r = await put(key, batchId, [{ id, values: { name: 'a', docs: [{ path, name: 'x.txt', size: 5, mime: 'text/plain' }] } }]);
      expect([path, r.status, errorsOf(r.body)?.docs]).toEqual([path, 422, 'File not found']);
    }
    expect(await rowCount()).toBe(before);
  });

  test('a path that is a row attachment (live or deleted) is refused', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/att-a.txt`;
    await putTestObject('table-files', path, 'hello', 'text/plain');
    const [att] = await adminSql<{ id: string }>(
      `insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, mime) values ($1, $2, $3, $4, 'a.txt', 5, 'text/plain') returning id`,
      [ws, tableId, id, path],
    );
    const item = { id, values: { name: 'a', docs: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] } };
    expect(errorsOf((await put(key, batchId, [item])).body)?.docs).toBe('File not found');
    await adminSql(`update public.row_attachments set deleted_at = now() where id = $1`, [att!.id]);
    expect(errorsOf((await put(key, batchId, [item])).body)?.docs).toBe('File not found');
  });

  test('an object over 25 MB, a type upload-url refuses, and a non-photo in a photo shot are refused', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const big = `${folder(id)}/big.txt`;
    const html = `${folder(id)}/page.html`;
    const txt = `${folder(id)}/note.txt`;
    await putTestObject('table-files', big, Buffer.alloc(26_214_401, 97), 'text/plain');
    await putTestObject('table-files', html, '<b>x</b>', 'text/html');
    await putTestObject('table-files', txt, 'hello', 'text/plain');
    const one = (path: string, name: string) => put(key, batchId, [{ id, values: { name: 'a', docs: [{ path, name, size: 1, mime: 'text/plain' }] } }]);
    expect(errorsOf((await one(big, 'big.txt')).body)?.docs).toBe('File not found');
    expect(errorsOf((await one(html, 'page.html')).body)?.docs).toBe('File not found');
    // the stored type must match the name's extension, as at upload-url
    expect(errorsOf((await one(txt, 'note.pdf')).body)?.docs).toBe('File not found');
    const shot = await put(key, batchId, [{ id, values: { name: 'a', photos: { shots: { bumper: { photos: [{ path: txt, name: 'note.txt', size: 1, mime: 'text/plain' }] } } } } }]);
    expect(shot.status).toBe(422);
    expect(errorsOf(shot.body)?.photos).toMatch(/not a photo type/);
    expect(await rowCount()).toBe(0);
  });

  test('guard: an ordinary POST and PATCH with the same ref, no upload record, are still refused', async () => {
    const id = uuidv7();
    const path = `${folder(id)}/old-1-a.txt`;
    await putTestObject('table-files', path, 'hello', 'text/plain');
    const ref = [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }];
    const created = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ id, values: { name: 'a', docs: ref } });
    expect([created.status, errorsOf(created.body)?.docs]).toEqual([422, 'File not found']);
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'b' } });
    expect(row.status).toBe(201);
    const rid = (row.body as { id: string; version: number }).id;
    const p2 = `${folder(rid)}/old-2-a.txt`;
    await putTestObject('table-files', p2, 'hello', 'text/plain');
    const patched = await as('alice').patch(`/v1/tables/${tableId}/rows/${rid}`).send({ values: { docs: [{ ...ref[0], path: p2 }] }, expectedVersion: (row.body as { version: number }).version });
    expect([patched.status, errorsOf(patched.body)?.docs]).toEqual([422, 'File not found']);
  });

  test('a closed window attaches nothing', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/old-1-a.txt`;
    await putTestObject('table-files', path, 'hello', 'text/plain');
    expect((await as('alice').delete(`${base()}/window`)).status).toBeLessThan(300);
    const r = await put(key, batchId, [{ id, values: { name: 'a', docs: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] } }]);
    expect(r.status).toBe(403);
    expect(await rowCount()).toBe(0);
  });

  test('a malformed path and an object without a Content-Type are refused for that cell (422), not a 500 for the call', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const odd = [`${folder(id)}/a//b.txt`, `${folder(id)}/a\\b.txt`, `${folder(id)}/dir/`, `${folder(id)}/${'x'.repeat(1100)}.txt`, `${folder(id)}/UPPER.txt`, `${folder(id)}/no-type.txt`];
    await putTestObject('table-files', `${folder(id)}/no-type.txt`, 'x', '').catch(() => undefined);
    for (const path of odd) {
      const r = await put(key, batchId, [{ id, values: { name: 'a', docs: [{ path, name: 'a.txt', size: 1, mime: 'text/plain' }] } }]);
      expect([path.slice(-12), r.status, errorsOf(r.body)?.docs]).toEqual([path.slice(-12), 422, 'File not found']);
    }
    expect(await rowCount()).toBe(0);
  });

  test('a name over 255 characters is refused', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/ok.txt`;
    await putTestObject('table-files', path, 'hello', 'text/plain');
    const r = await put(key, batchId, [{ id, values: { name: 'a', docs: [{ path, name: `${'n'.repeat(252)}.txt`, size: 1, mime: 'text/plain' }] } }]);
    expect(r.status).toBe(422);
  });

  test('a key without the migration scope and a revoked migration key attach nothing', async () => {
    const { key, keyId, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/old-1-a.txt`;
    await putTestObject('table-files', path, 'hello', 'text/plain');
    const item = { id, values: { name: 'a', docs: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] } };
    const other = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'plain', scopes: ['rows:write'] });
    if (other.status === 201) expect((await put((other.body as { key: string }).key, batchId, [item])).status).toBeGreaterThanOrEqual(401);
    expect((await as('alice').post(`/v1/workspaces/${ws}/api-keys/${keyId}/revoke`).send({ reason: 'stop' })).status).toBe(200);
    expect((await put(key, batchId, [item])).status).toBeGreaterThanOrEqual(401);
    expect(await rowCount()).toBe(0);
  });

  test('a migrated object stays a file cell\'s after the cell is cleared: the attachment register refuses it (409)', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const path = `${folder(id)}/${uuidv7()}-a.txt`; // the one object shape the attachment register accepts
    await putTestObject('table-files', path, 'hello', 'text/plain');
    expect((await put(key, batchId, [{ id, values: { name: 'a', docs: [{ path, name: 'a.txt', size: 5, mime: 'text/plain' }] } }])).status).toBe(200);
    // the cell stops holding it (an ordinary user edit; the row is no longer untouched by migration)
    const [{ version }] = await adminSql<{ version: number }>(`select version from ${await relOf(adminSql, tableId)} where id = $1`, [id]);
    const cleared = await as('alice').patch(`/v1/tables/${tableId}/rows/${id}`).send({ values: { docs: [] }, expectedVersion: version });
    expect(cleared.status).toBe(200);
    const reg = await as('alice').post(`/v1/tables/${tableId}/rows/${id}/attachments`).send({ path, name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(reg.status).toBe(409);
  });
});
