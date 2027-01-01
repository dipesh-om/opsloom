import { type RowDTO, type RunDTO, type SignedUploadDTO } from '@wb/types';
import { adminClient, adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { addRole, colReq, dropCreatedWorkspaces, makeForm, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { ensureBucket, uploadWithToken } from '../support/storage';

// PFP-T3: a step form with a photo_checklist field commits its value to the bound row. The photos are attached
// (validated against the upload records, size and type from storage) only when the step commits; a person without
// edit on the column is refused as a whole, never saved without the photos. Tag `[engine]`.

jest.setTimeout(90_000);

const CHECKLIST = { groups: [{ id: 'front', title: 'Front', shots: [{ id: 'bumper', label: 'Front bumper' }, { id: 'plate', label: 'Number plate' }] }] };
const formOf = (fields: unknown[]) =>
  ({
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
    sections: [{ id: 's1', title: 'Inspection', description: null, columns: 1, visible_if: null, fields }],
    actions: [],
  }) as never;

describe('[engine] step commit with a photo checklist field', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let otherTableId: string;
  let statusColId: string;
  let photosColId: string;
  let otherPhotosColId: string;

  const upload = async (rowId: string, name: string, table = tableId, column = photosColId): Promise<SignedUploadDTO> => {
    const u = await as('alice').post(`/v1/tables/${table}/files/upload-url`).send({ columnId: column, rowId, name, size: 4, mime: 'image/jpeg' });
    if (u.status !== 201) throw new Error(`upload-url ${u.status} ${JSON.stringify(u.body)}`);
    await uploadWithToken(u.body as SignedUploadDTO, 'jpeg', 'image/jpeg');
    return u.body as SignedUploadDTO;
  };
  const photo = (s: SignedUploadDTO, name: string) => ({ path: s.path, name, size: 1, mime: 'image/jpeg' });
  const value = (...shots: [string, SignedUploadDTO, string][]) => ({ shots: Object.fromEntries(shots.map(([id, s, n]) => [id, { photos: [photo(s, n)] }])) });

  /** A new row with a started run at `start`. */
  const startRun = async (note: string): Promise<{ rowId: string; run: string }> => {
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { note } }).expect(201);
    const rowId = (row.body as RowDTO).id;
    const run = await as('alice').post(`/v1/tables/${tableId}/rows/${rowId}/runs/${statusColId}`).send({ input: {} });
    if (run.status !== 201) throw new Error(`start run ${run.status} ${JSON.stringify(run.body)}`);
    return { rowId, run: (run.body as RunDTO).id };
  };
  const rowOf = async (rowId: string): Promise<RowDTO> => (await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`).expect(200)).body.row as RowDTO;
  const stateOf = async (run: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [run]))[0]!.key;

  beforeAll(async () => {
    await ensureBucket('table-files', 26_214_400);
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const table = await makeTable(ws, 'alice', 'assets', [
      colReq('text', { key: 'note' }),
      colReq('photo_checklist', { key: 'photos', options: { checklist: CHECKLIST } }),
    ]);
    tableId = table.id;
    photosColId = table.columns.find((c) => c.key === 'photos')!.id;
    otherTableId = (await makeTable(ws, 'alice', 'other_assets', [colReq('text', { key: 'note' }), colReq('photo_checklist', { key: 'photos', options: { checklist: CHECKLIST } })])).id;
    otherPhotosColId = (await as('alice').get(`/v1/tables/${otherTableId}`)).body.columns.find((c: { key: string }) => c.key === 'photos').id;

    const noteField = { key: 'note', type: 'text', column: 'note' };
    const required = await makeForm(ws, { tableId, definition: formOf([noteField, { key: 'photos', type: 'photo_checklist', column: 'photos', required: true }]), publish: true });
    const optional = await makeForm(ws, { tableId, definition: formOf([noteField, { key: 'photos', type: 'photo_checklist', column: 'photos' }]), publish: true });
    const w = await makeWorkflow(ws, 'alice', {
      key: 'inspection_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'inspect', name: 'Inspect', fromStateKey: 'start', toStateKey: 'done' },
        { key: 'inspect_optional', name: 'Inspect (optional photos)', fromStateKey: 'start', toStateKey: 'done' },
      ],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusColId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set form_id = $2, form_version_id = $3 where version_id = $1 and key = 'inspect'`, [w.versionId, required.formId, required.versionId]);
      await c.query(`update public.transitions set form_id = $2, form_version_id = $3, allowed_roles = '{inspector}' where version_id = $1 and key = 'inspect_optional'`, [w.versionId, optional.formId, optional.versionId]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    // carol may fire inspect_optional and edit the note, but only read the photos (levels are the highest over her roles)
    await addRole(ws, 'inspector', []);
    await setRoleKeys(ws, 'carol', ['inspector']);
    await setGrant(ws, tableId, 'inspector', ['view', 'edit']);
    for (const role of ['member', 'inspector']) await setColumnLevel(ws, tableId, 'photos', role, 'read');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('commit with a complete checklist attaches the photos and stores the value', async () => {
    const { rowId, run } = await startRun('A-1');
    const bumper = await upload(rowId, 'bumper.jpg');
    const plate = await upload(rowId, 'plate.jpg');
    const r = await as('alice').post(`/v1/runs/${run}/transitions/inspect`).send({ input: { note: 'ok', photos: value(['bumper', bumper, 'bumper.jpg'], ['plate', plate, 'plate.jpg']) } });
    expect(r.status).toBe(200);
    const row = await rowOf(rowId);
    expect(row.values.note).toBe('ok');
    // the stored size and type are the object's own (4 bytes), not the submitted 1
    expect(row.values.photos).toEqual({
      shots: {
        bumper: { photos: [{ path: bumper.path, name: 'bumper.jpg', size: 4, mime: 'image/jpeg' }] },
        plate: { photos: [{ path: plate.path, name: 'plate.jpg', size: 4, mime: 'image/jpeg' }] },
      },
    });
    expect(await stateOf(run)).toBe('done');
  });

  test('commit with an incomplete required checklist fails with the shortfall lines', async () => {
    const { rowId, run } = await startRun('A-2');
    const bumper = await upload(rowId, 'bumper.jpg');
    const r = await as('alice').post(`/v1/runs/${run}/transitions/inspect`).send({ input: { note: 'half', photos: value(['bumper', bumper, 'bumper.jpg']) } });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_form');
    expect(JSON.stringify(r.body.details.errors.photos)).toContain('Number plate');
    // nothing of the step was saved
    const row = await rowOf(rowId);
    expect(row.values.note).toBe('A-2');
    expect(row.values.photos ?? null).toBeNull();
    expect(await stateOf(run)).toBe('start');
  });

  test('commit refuses a checklist value without column edit access', async () => {
    const { rowId, run } = await startRun('A-3');
    // alice uploads against the row; carol only has read on the column
    const bumper = await upload(rowId, 'bumper.jpg');
    const refused = await as('carol').post(`/v1/runs/${run}/transitions/inspect_optional`).send({ input: { note: 'changed', photos: value(['bumper', bumper, 'bumper.jpg']) } });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('invalid_form');
    expect(refused.body.details.errors).toHaveProperty('photos');
    // the rest of the step was NOT saved either, and the photos are not on the row
    const row = await rowOf(rowId);
    expect(row.values.note).toBe('A-3');
    expect(row.values.photos ?? null).toBeNull();
    expect(await stateOf(run)).toBe('start');
    // the same person commits the same step without a checklist value
    const ok = await as('carol').post(`/v1/runs/${run}/transitions/inspect_optional`).send({ input: { note: 'changed' } });
    expect(ok.status).toBe(200);
    expect((await rowOf(rowId)).values.note).toBe('changed');
  });

  test('uploaded photos without a commit are not attached', async () => {
    const { rowId, run } = await startRun('A-4');
    const bumper = await upload(rowId, 'bumper.jpg');
    const plate = await upload(rowId, 'plate.jpg');
    // never committed
    const before = await rowOf(rowId);
    expect(before.values.photos ?? null).toBeNull();
    // a commit that fails (incomplete) leaves them unattached too
    const r = await as('alice').post(`/v1/runs/${run}/transitions/inspect`).send({ input: { photos: value(['bumper', bumper, 'bumper.jpg']) } });
    expect(r.status).toBe(422);
    const row = await rowOf(rowId);
    expect(row.values.photos ?? null).toBeNull();
    // the row is untouched: same version as before the failed commit
    expect(row.version).toBe(before.version);
    expect(await stateOf(run)).toBe('start');
  });

  test('a photo path from another table or workspace is refused', async () => {
    const { rowId, run } = await startRun('A-5');
    const plate = await upload(rowId, 'plate.jpg');
    const bad = (path: string) => ({ shots: { bumper: { photos: [{ path, name: 'x.jpg', size: 1, mime: 'image/jpeg' }] }, plate: { photos: [photo(plate, 'plate.jpg')] } } });
    const otherWs = (await makeWorkspace('alice', {})).id;
    // a photo really uploaded to a row of another table is refused too
    const otherRow = (await as('alice').post(`/v1/tables/${otherTableId}/rows`).send({ values: { note: 'O' } }).expect(201)).body as RowDTO;
    const onOtherTable = await upload(otherRow.id, 'o.jpg', otherTableId, otherPhotosColId);
    for (const path of [onOtherTable.path, `${ws}/${otherTableId}/${rowId}/x.jpg`, `${otherWs}/${tableId}/${rowId}/x.jpg`, `${ws}/${tableId}/${rowId}/../x.jpg`]) {
      const r = await as('alice').post(`/v1/runs/${run}/transitions/inspect`).send({ input: { note: 'bad', photos: bad(path) } });
      expect(r.status).toBe(422);
    }
    // a path issued for another row of the same table
    const other = (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { note: 'B' } }).expect(201)).body as RowDTO;
    const onOther = await upload(other.id, 'b.jpg');
    const cross = await as('alice').post(`/v1/runs/${run}/transitions/inspect`).send({ input: { note: 'bad', photos: bad(onOther.path) } });
    expect(cross.status).toBe(422);
    const row = await rowOf(rowId);
    expect(row.values.note).toBe('A-5');
    expect(row.values.photos ?? null).toBeNull();
    expect(await stateOf(run)).toBe('start');
  });
});
