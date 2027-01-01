import { BulkResultSchema, ErrorEnvelopeSchema, type RowDTO, RowDetailDTOSchema, RowDTOSchema, SignedUploadDTOSchema, uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { ensureBucket } from '../support/storage';

// Task 13: every RowsModule response parses with its DTO schema (RowDTO, RowDetailDTO, BulkResult, ErrorEnvelope
// for 409/422). Tag `[rows]`.

describe('[rows] row contracts', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    await ensureBucket('table-files', 26_214_400);
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST, GET, PATCH, archive and restore of rows match RowDTO / RowDetailDTO', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_rows', [colReq('text', { key: 'name' })]);

    const created = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } });
    expect(created.status).toBe(201);
    const row = RowDTOSchema.strict().parse(created.body);

    const detail = await as('alice').get(`/v1/tables/${tbl.id}/rows/${row.id}`);
    expect(detail.status).toBe(200);
    RowDetailDTOSchema.strict().parse(detail.body);

    const patched = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'B' }, expectedVersion: row.version });
    expect(patched.status).toBe(200);
    expect(RowDTOSchema.strict().parse(patched.body).values.name).toBe('B');

    const archived = await as('alice').post(`/v1/tables/${tbl.id}/rows/${row.id}/archive`);
    expect(archived.status).toBe(200);
    expect(RowDTOSchema.strict().parse(archived.body).archivedAt).not.toBeNull();

    const restored = await as('alice').post(`/v1/tables/${tbl.id}/rows/${row.id}/restore`);
    expect(restored.status).toBe(200);
    expect(RowDTOSchema.strict().parse(restored.body).archivedAt).toBeNull();
  });

  test('bulk PATCH and bulk archive match BulkResult', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_bulk', [colReq('text', { key: 'name' })]);
    const a = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } })).body as RowDTO;
    const b = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'B' } })).body as RowDTO;

    const bulkPatch = await as('alice').patch(`/v1/tables/${tbl.id}/rows`).send({ rowIds: [a.id, b.id], values: { name: 'Z' } });
    expect(bulkPatch.status).toBe(200);
    BulkResultSchema.strict().parse(bulkPatch.body);

    const bulkArchive = await as('alice').post(`/v1/tables/${tbl.id}/rows/archive`).send({ rowIds: [a.id, b.id] });
    expect(bulkArchive.status).toBe(200);
    BulkResultSchema.strict().parse(bulkArchive.body);
  });

  test('row errors (409/422) match ErrorEnvelope', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_row_errs', [colReq('number', { key: 'amount', required: true })]);
    const row = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { amount: 1 } })).body as RowDTO;
    for (const r of [
      await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { amount: 'not a number' } }), // 422 invalid_values
      await as('alice').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { amount: 2 }, expectedVersion: row.version - 1 }), // 409 version_conflict
      await as('alice').get(`/v1/tables/${tbl.id}/rows/${uuidv7()}`), // 404 not_found
      await as('carol').patch(`/v1/tables/${tbl.id}/rows`).send({ rowIds: Array.from({ length: 501 }, () => uuidv7()), values: {} }), // 422 validation_failed
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });

  test('POST files/upload-url matches SignedUploadDTO; a non-file column matches ErrorEnvelope', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_files', [colReq('text', { key: 'name' }), colReq('file', { key: 'attachments' })]);
    const row = (await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } })).body as RowDTO;
    const fileColumnId = tbl.columns.find((c) => c.key === 'attachments')!.id;
    const nameColumnId = tbl.columns.find((c) => c.key === 'name')!.id;

    const signed = await as('alice')
      .post(`/v1/tables/${tbl.id}/files/upload-url`)
      .send({ columnId: fileColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(signed.status).toBe(201);
    SignedUploadDTOSchema.strict().parse(signed.body);

    const bad = await as('alice')
      .post(`/v1/tables/${tbl.id}/files/upload-url`)
      .send({ columnId: nameColumnId, rowId: row.id, name: 'a.txt', size: 5, mime: 'text/plain' });
    expect(bad.status).toBe(422);
    expect(() => ErrorEnvelopeSchema.parse(bad.body)).not.toThrow();
  });
});
