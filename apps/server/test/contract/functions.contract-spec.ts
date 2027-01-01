import {
  ErrorEnvelopeSchema,
  FunctionDefinitionSchema,
  FunctionDetailDTOSchema,
  FunctionTestReportSchema,
  FunctionVersionSchema,
  ResolvedBindingsSchema,
  RunFunctionResultSchema,
  type TypeSchema,
} from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };

describe('[functions] definition contracts', () => {
  let t: TestApp;
  let ws: string;
  let fn: z.infer<typeof FunctionDefinitionSchema>;
  let draft: z.infer<typeof FunctionVersionSchema>;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST /v1/workspaces/:ws/functions matches FunctionDefinition', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'contract', name: 'Contract', description: 'd' });
    expect(r.status).toBe(201);
    fn = FunctionDefinitionSchema.parse(r.body);
    expect(fn.description).toBe('d');
  });

  test('GET /v1/workspaces/:ws/functions matches FunctionDefinition[]', async () => {
    const r = await as('carol').get(`/v1/workspaces/${ws}/functions`);
    expect(r.status).toBe(200);
    expect(z.array(FunctionDefinitionSchema).parse(r.body)).toHaveLength(1);
  });

  test('POST /v1/functions/:id/draft matches FunctionVersion', async () => {
    const r = await as('alice').post(`/v1/functions/${fn.id}/draft`);
    expect(r.status).toBe(200);
    draft = FunctionVersionSchema.parse(r.body);
  });

  test('PUT /v1/function-versions/:id matches FunctionVersion', async () => {
    const r = await as('alice')
      .put(`/v1/function-versions/${draft.id}`)
      .send({ inputSchema: obj, outputSchema: obj, code: '(i) => i', tests: [{ name: 'echo', input: {}, fixtures: { a: 1 }, expect: {} }] });
    expect(r.status).toBe(200);
    expect(FunctionVersionSchema.parse(r.body).tests[0].fixtures).toEqual({ a: 1 });
  });

  test('GET /v1/functions/:id matches FunctionDetailDTO', async () => {
    const r = await as('carol').get(`/v1/functions/${fn.id}`);
    expect(r.status).toBe(200);
    const d = FunctionDetailDTOSchema.parse(r.body);
    expect(d.draftVersionId).toBe(draft.id);
  });

  test('PATCH /v1/functions/:id matches FunctionDefinition', async () => {
    const r = await as('alice').patch(`/v1/functions/${fn.id}`).send({ description: 'contract description' });
    expect(r.status).toBe(200);
    expect(FunctionDefinitionSchema.parse(r.body).description).toBe('contract description');
  });

  test('errors are ErrorEnvelopes', async () => {
    const dup = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'contract', name: 'Again' });
    expect(dup.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(dup.body).code).toBe('duplicate_key');

    const denied = await as('carol').post(`/v1/workspaces/${ws}/functions`).send({ key: 'nope', name: 'Nope' });
    expect(denied.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(denied.body).code).toBe('missing_permission');

    const invalid = await as('alice').put(`/v1/function-versions/${draft.id}`).send({ code: 1 });
    expect(invalid.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(invalid.body).code).toBe('validation_failed');

    const missing = await as('alice').get('/v1/functions/00000000-0000-7000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(missing.body).code).toBe('not_found');

    await adminSql(`update public.function_versions set status = 'published', published_at = now() where id = $1`, [draft.id]);
    await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [fn.id, draft.id]);
    const frozen = await as('alice').put(`/v1/function-versions/${draft.id}`).send({ inputSchema: obj, outputSchema: obj, code: '() => ({})', tests: [] });
    expect(frozen.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(frozen.body).code).toBe('not_draft');
  });
});

describe('[functions] test/publish contracts', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST /v1/function-versions/:id/test matches FunctionTestReport, and publish matches FunctionVersion', async () => {
    const fn = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'tp_contract', name: 'TP' })).body;
    const draft = (await as('alice').post(`/v1/functions/${fn.id}/draft`)).body;
    await as('alice')
      .put(`/v1/function-versions/${draft.id}`)
      .send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });

    const r = await as('alice').post(`/v1/function-versions/${draft.id}/test`);
    expect(r.status).toBe(200);
    expect(FunctionTestReportSchema.parse(r.body).ok).toBe(true);

    const p = await as('alice').post(`/v1/function-versions/${draft.id}/publish`);
    expect(p.status).toBe(200);
    expect(FunctionVersionSchema.parse(p.body).status).toBe('published');
  });

  test('publish errors are ErrorEnvelopes (tests_failed with no tests)', async () => {
    const fn = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'tp_fail', name: 'TP2' })).body;
    const draft = (await as('alice').post(`/v1/functions/${fn.id}/draft`)).body;
    const r = await as('alice').post(`/v1/function-versions/${draft.id}/publish`);
    expect(r.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(r.body).code).toBe('tests_failed');
  });
});

describe('[types] function-version types contract', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('GET /v1/function-versions/:id/types matches {declarations: string}', async () => {
    const fn = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'types_contract', name: 'Types' })).body;
    const draft = (await as('alice').post(`/v1/functions/${fn.id}/draft`)).body;
    const r = await as('alice').get(`/v1/function-versions/${draft.id}/types`);
    expect(r.status).toBe(200);
    const body = z.object({ declarations: z.string() }).parse(r.body);
    expect(body.declarations).toContain('declare function main');
    expect(body.declarations).toContain('interface Helpers');
  });
});

describe('[functions] bindings contract', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST /v1/workspaces/:ws/functions/bindings matches ResolvedBindings', async () => {
    const table = await makeTable(ws, 'alice', 'contract_tbl', [colReq('text', { key: 'name' })]);
    expect((await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'x' } })).status).toBe(201);
    const r = await as('alice')
      .post(`/v1/workspaces/${ws}/functions/bindings`)
      .send({ bindings: [{ name: 'rows', kind: 'query', table: 'contract_tbl', limit: 10 }] });
    expect(r.status).toBe(200);
    expect(ResolvedBindingsSchema.parse(r.body).values.rows).toHaveLength(1);
  });
});

describe('[functions] run contract', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST /v1/workspaces/:ws/functions/run matches RunFunctionResult', async () => {
    const fn = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'run_contract', name: 'Run' })).body;
    const draft = (await as('alice').post(`/v1/functions/${fn.id}/draft`)).body;
    await as('alice')
      .put(`/v1/function-versions/${draft.id}`)
      .send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({ score: 1 })', tests: [{ name: 't', input: {}, expect: { score: 1 } }] });
    await as('alice').post(`/v1/function-versions/${draft.id}/publish`);

    const r = await as('alice').post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: draft.id, bindings: [], context: 'form' });
    expect(r.status).toBe(200);
    expect(RunFunctionResultSchema.parse(r.body)).toMatchObject({ ok: true, output: { score: 1 } });
  });
});
