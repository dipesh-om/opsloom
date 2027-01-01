import { type RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

// The activity feed on the REAL access service: row history names a column by key and a key is reused after a delete, so a
// hidden column recreated readable must not show the old column's values. `carol` is a plain member; `bob` is an admin.

jest.setTimeout(90_000);

let t: TestApp;
let ws: string;
beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

describe('[collab] activity feed: history follows the column, not its key', () => {
  test('a hidden column deleted and recreated readable under the same key shows none of the old values', async () => {
    const tbl = await makeTable(ws, 'bob', 'act_recreate', [colReq('text', { key: 'name' }), colReq('text', { key: 'salary' })]);
    await setGrant(ws, tbl.id, 'member', ['view']);
    await setColumnLevel(ws, tbl.id, 'name', 'member', 'read');
    await setColumnLevel(ws, tbl.id, 'salary', 'member', 'hidden');
    const row = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'N', salary: 'OLD-SECRET-1' } })).body as RowDTO;
    const v2 = (await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { salary: 'OLD-SECRET-2' }, expectedVersion: row.version })).body as RowDTO;
    const oldCol = tbl.columns.find((c) => c.key === 'salary')!.id;
    expect((await as('bob').delete(`/v1/columns/${oldCol}`)).status).toBe(204);
    expect((await as('bob').post(`/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'salary' }))).status).toBe(201);
    await setColumnLevel(ws, tbl.id, 'salary', 'member', 'read');
    expect((await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { salary: 'NEW-1' }, expectedVersion: v2.version })).status).toBe(200);

    const feed = await as('carol').get(`/v1/tables/${tbl.id}/rows/${row.id}/activity`);
    expect(feed.status).toBe(200);
    const text = JSON.stringify(feed.body);
    expect(text).not.toContain('OLD-SECRET');
    expect(text).toContain('NEW-1');
  });
});
