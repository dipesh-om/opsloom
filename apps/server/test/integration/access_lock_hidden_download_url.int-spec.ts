// A `hidden` state lock reaches the download link of a file cell (GET /v1/tables/:id/rows/:rowId/files/download-url). The route reads
// the row through the ordinary row read, so the held cell of a locked file column is not there for a member and the link is `404 not_found`
// (the same answer as a path the cell does not hold: nothing says the file exists). The manager reads the cell and gets a url.
// Fixture: a table with a file column `docs`; the state `review` hides `docs`; one row in `start`, one in `review`, each holding a real stored file.
import type { RowDTO, SignedUploadDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';
import { ensureBucket, uploadWithToken } from '../support/storage';

describe('[security] [access] a hidden state lock reaches the download link of a file cell', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let table: { id: string; columns: { id: string; key: string }[] };
  let docsId: string;
  let open: { id: string; path: string };
  let locked: { id: string; path: string };

  /** A row with one real stored file in `docs`, written by the manager through the ordinary upload and row write. */
  const rowWithFile = async (name: string): Promise<{ id: string; path: string }> => {
    const row = (await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { title: name } })).body as RowDTO;
    const u = await as('alice').post(`/v1/tables/${table.id}/files/upload-url`).send({ columnId: docsId, rowId: row.id, name: `${name}.txt`, size: 5, mime: 'text/plain' });
    expect(u.status).toBe(201);
    const dto = u.body as SignedUploadDTO;
    await uploadWithToken(dto, 'hello', 'text/plain');
    const saved = await as('alice')
      .patch(`/v1/tables/${table.id}/rows/${row.id}`)
      .send({ values: { docs: [{ path: dto.path, name: `${name}.txt`, size: 5, mime: 'text/plain' }] }, expectedVersion: row.version });
    expect(saved.status).toBe(200);
    return { id: row.id, path: dto.path };
  };
  const download = (user: 'alice' | 'carol', r: { id: string; path: string }) => as(user).get(`/v1/tables/${table.id}/rows/${r.id}/files/download-url`).query({ column: docsId, path: r.path });

  beforeAll(async () => {
    await ensureBucket('table-files', 26_214_400);
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await setRoleKeys(ws, 'carol', ['clerk']);
    table = await makeTable(ws, 'alice', 'slh_download', [colReq('text', { key: 'title' }), colReq('file', { key: 'docs' })]);
    docsId = table.columns.find((c) => c.key === 'docs')!.id;
    const wf = await makeWorkflow(ws, 'alice', {
      key: 'slh_download_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId: table.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    await setGrant(ws, table.id, 'clerk', ['view']);
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'review', $3, 'hidden')`, [ws, wf.workflowId, docsId]);
    [open, locked] = [await rowWithFile('open'), await rowWithFile('locked')];
    const stage = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'stage'`, [table.id]))[0]!.id;
    await adminSql(`update ${await relOf(adminSql, table.id)} set "${await columnPhysicalOf(adminSql, stage)}" = 'review' where id = $1`, [locked.id]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('[core] a member gets a url for the file of a row in a state that does not hide the column', async () => {
    const r = await download('carol', open);
    expect(r.status).toBe(200);
    expect(await (await fetch(r.body.url)).text()).toBe('hello');
  });

  test('[core] a member is refused the url of the file of a row in the state that hides the column, as for a file that is not there', async () => {
    const r = await download('carol', locked);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
    expect(JSON.stringify(r.body)).not.toContain('url');
  });

  test('[core] the manager still gets the url of the same file', async () => {
    const r = await download('alice', locked);
    expect(r.status).toBe(200);
    expect(await (await fetch(r.body.url)).text()).toBe('hello');
  });
});
