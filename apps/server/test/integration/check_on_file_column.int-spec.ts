// An approval check on a file column: the transition is refused while the file cell is empty (never set, or cleared) and passes
// once a file is in it. The checks of a workflow read `row.<column>`; a file cell is a list of files, so "has a file" is the
// truthiness of that list. file_attach and photo_checklist* cover attaching; transition_pipeline covers a refusal by a check on a
// text or number cell; this is the file cell as the subject of a check.
import type { NamedCheck, RowDTO, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { ensureBucket, putTestObject, removeTestObjects } from '../support/storage';

const BUCKET = 'table-files';
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const hasFile: NamedCheck = { key: 'has_file', label: 'has a file', rule: { '!!': [{ var: 'row.docs' }] } as NamedCheck['rule'], message: 'Attachment required', severity: 'block' };

describe('[engine] a check on a file column', () => {
  let t: TestApp;
  let ws: string;
  let claims: string;
  let statusCol: string;
  let docsCol: string;
  const put: string[] = [];

  const makeClaim = async (): Promise<{ row: string; version: number; run: string }> => {
    const r = await as('alice').post(`/v1/tables/${claims}/rows`).send({ values: { code: `c-${Math.random().toString(36).slice(2, 8)}` } });
    expect(r.status).toBe(201);
    const row = r.body as RowDTO;
    const run = await as('alice').post(`/v1/tables/${claims}/rows/${row.id}/runs/${statusCol}`).send({ input: {} });
    expect(run.status).toBe(201);
    // the start wrote the status cell: read the row again for its version
    const { version } = ((await as('alice').get(`/v1/tables/${claims}/rows/${row.id}`).expect(200)).body as { row: RowDTO }).row;
    return { row: row.id, version, run: (run.body as RunDTO).id };
  };
  const upload = async (row: string): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${claims}/files/upload-url`).send({ columnId: docsCol, rowId: row, name: 'proof.pdf', size: 100, mime: 'application/pdf' });
    expect(r.status).toBe(201);
    const { path } = r.body as { path: string };
    await ensureBucket(BUCKET);
    await putTestObject(BUCKET, path, Buffer.alloc(100, 1), 'application/pdf');
    put.push(path);
    return path;
  };
  const setDocs = async (row: string, version: number, docs: unknown[]): Promise<number> => {
    const r = await as('alice').patch(`/v1/tables/${claims}/rows/${row}`).send({ values: { docs }, expectedVersion: version });
    expect(r.status).toBe(200);
    return (r.body as RowDTO).version;
  };
  const approve = (run: string) => as('alice').post(`/v1/runs/${run}/transitions/approve`).send({ input: {} });
  const stateOf = async (run: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [run]))[0].key;
  const refusedByAttachment = (r: { status: number; body: { code?: string; details?: { failures?: { key: string; message: string }[] } } }): void => {
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('checks_failed');
    expect(r.body.details?.failures).toEqual([{ key: 'has_file', message: 'Attachment required', severity: 'block' }]);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    const table = await makeTable(ws, 'alice', 'cfc_claims', [colReq('text', { key: 'code', unique: true }), colReq('file', { key: 'docs' })]);
    claims = table.id;
    docsCol = table.columns.find((c) => c.key === 'docs')!.id;
    await makeWorkflow(ws, 'alice', {
      key: 'cfc_wf',
      states: [st('pending', 'initial'), st('approved', 'final')],
      transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'pending', toStateKey: 'approved', checks: [hasFile] }],
      binding: { tableId: claims, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusCol = ((await as('alice').get(`/v1/tables/${claims}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });
  afterAll(async () => {
    if (put.length) await removeTestObjects(BUCKET, put);
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('refused while the file cell was never set; passes once a file is in it', async () => {
    const { row, version, run } = await makeClaim();
    refusedByAttachment(await approve(run));
    expect(await stateOf(run)).toBe('pending');

    const path = await upload(row);
    await setDocs(row, version, [{ path, name: 'proof.pdf', size: 100, mime: 'application/pdf' }]);
    const ok = await approve(run);
    expect(ok.status).toBe(200);
    expect(await stateOf(run)).toBe('approved');
  });

  test('refused again when the file is removed from the cell (an empty list is no file)', async () => {
    const { row, version, run } = await makeClaim();
    const path = await upload(row);
    const v2 = await setDocs(row, version, [{ path, name: 'proof.pdf', size: 100, mime: 'application/pdf' }]);
    await setDocs(row, v2, []);
    refusedByAttachment(await approve(run));
    expect(await stateOf(run)).toBe('pending');
  });
});
