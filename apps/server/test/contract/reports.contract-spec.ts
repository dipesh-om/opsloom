import { ErrorEnvelopeSchema, ReportDTOSchema, ReportDefinitionSaveDTOSchema, ReportSummaryDTOSchema, type ReportDefinition } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const DEF: ReportDefinition = {
  version: 1,
  source: { kind: 'table', table: 'trips' },
  joins: [],
  filters: [{ column: 'km', op: 'gt', value: 0 }],
  dimensions: [{ key: 'trip', label: 'Trip', ref: 'id' }],
  measures: [{ key: 'km_total', label: 'Km', fn: 'sum', ref: 'km' }, { key: 'n', label: 'Trips', fn: 'count' }],
};

describe('[reports] contracts', () => {
  let t: TestApp;
  let ws: string;
  let id: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    await adminSql(`update public.workspaces set settings = jsonb_build_object('reports', jsonb_build_object('enabled', true)) where id = $1`, [ws]);
    await makeTable(ws, 'alice', 'trips', [colReq('number', { key: 'km' })]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST /v1/workspaces/:ws/reports matches ReportDTO (201)', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/reports`).send({ key: 'contract_rep', name: 'Contract', description: 'd', definition: DEF });
    expect(r.status).toBe(201);
    const d = ReportDTOSchema.parse(r.body);
    id = d.id;
    expect(d).toMatchObject({ status: 'draft', description: 'd', lockVersion: 0 });
    expect(d.definition).toEqual(DEF);
  });

  test('GET list and detail match their DTOs', async () => {
    const list = await as('alice').get(`/v1/workspaces/${ws}/reports`);
    expect(z.array(ReportSummaryDTOSchema).parse(list.body)).toHaveLength(1);
    ReportDTOSchema.parse((await as('alice').get(`/v1/reports/${id}`)).body);
  });

  test('PUT /v1/reports/:id/definition matches {report, problems}', async () => {
    const r = await as('alice').put(`/v1/reports/${id}/definition`).send({ definition: DEF, lockVersion: 0 });
    expect(r.status).toBe(200);
    const d = ReportDefinitionSaveDTOSchema.parse(r.body);
    expect(d.report.lockVersion).toBe(1);
    expect(d.problems).toEqual([]);
  });

  test('errors carry the envelope: stale lockVersion, invalid_definition with problems, invalid_key', async () => {
    const stale = await as('alice').put(`/v1/reports/${id}/definition`).send({ definition: DEF, lockVersion: 0 });
    expect([stale.status, ErrorEnvelopeSchema.parse(stale.body).code]).toEqual([409, 'conflict']);
    const bad = await as('alice').post(`/v1/workspaces/${ws}/reports`).send({ key: 'bad_def', name: 'x', definition: { ...DEF, dimensions: [{ key: 'z', label: 'Z', ref: 'nope' }] } });
    const e = ErrorEnvelopeSchema.parse(bad.body);
    expect([bad.status, e.code]).toEqual([422, 'invalid_definition']);
    expect(z.object({ problems: z.array(z.object({ path: z.string(), code: z.string(), message: z.string() })).min(1) }).parse(e.details).problems[0].code).toBe('unknown_column');
    const key = await as('alice').post(`/v1/workspaces/${ws}/reports`).send({ key: 'Not Valid', name: 'x', definition: DEF });
    expect([key.status, ErrorEnvelopeSchema.parse(key.body).code]).toEqual([422, 'invalid_key']);
  });

  test('DELETE /v1/reports/:id answers 204 with no body', async () => {
    const r = await as('alice').delete(`/v1/reports/${id}`);
    expect(r.status).toBe(204);
    expect(r.text).toBe('');
  });

  test('the routes are in the OpenAPI document with their schemas', async () => {
    const doc = (await as('alice').get('/v1/openapi.json')).body as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(doc.paths['/v1/workspaces/{ws}/reports'] ?? {}).sort()).toEqual(['get', 'post']);
    expect(Object.keys(doc.paths['/v1/reports/{id}'] ?? {}).sort()).toEqual(['delete', 'get']);
    expect(Object.keys(doc.paths['/v1/reports/{id}/definition'] ?? {})).toEqual(['put']);
  });
});
