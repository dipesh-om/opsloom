// SP3-00 R1e: `PATCH /v1/workflow-versions/:id` sets or clears a draft version's `runVariablesSchema`.
import type { TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const schema: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { reviewer: { type: 'string', 'x-wb-type': 'text' } },
};

describe('[workflows] run variables schema PATCH', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;
  const draft = async (): Promise<string> => ((await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: `rv_${++n}`, name: 'RV' })).body as { versions: { id: string }[] }).versions[0].id;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a draft stores the schema and clearing it stores none; each change is audited', async () => {
    const v = await draft();
    const set = await as('alice').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: schema });
    expect(set.status).toBe(200);
    expect(set.body.runVariablesSchema).toEqual(schema);
    expect((await as('alice').get(`/v1/workflow-versions/${v}`)).body.version.runVariablesSchema).toEqual(schema);
    const cleared = await as('alice').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.runVariablesSchema).toBeNull();
    const rows = await adminSql<{ data: { cleared: boolean } }>(`select data from audit_log where workspace_id = $1 and action = 'workflow.run_variables_updated' and target_id = $2 order by created_at`, [ws, v]);
    expect(rows.map((r) => r.data.cleared)).toEqual([false, true]);
  });

  test('a body without it leaves the stored schema alone', async () => {
    const v = await draft();
    await as('alice').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: schema });
    expect((await as('alice').patch(`/v1/workflow-versions/${v}`).send({ startChecks: [] })).body.runVariablesSchema).toEqual(schema);
  });

  test('a schema that is not a type schema is refused, and nothing is stored', async () => {
    const v = await draft();
    expect((await as('alice').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: { type: 'nonsense' } })).status).toBe(422);
    expect((await as('alice').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: 'text' })).status).toBe(422);
    expect((await as('alice').get(`/v1/workflow-versions/${v}`)).body.version.runVariablesSchema).toBeNull();
  });

  test('a schema nested past the cap is refused', async () => {
    const v = await draft();
    let deep: TypeSchema = { type: 'string', 'x-wb-type': 'text' };
    for (let i = 0; i < 120; i++) deep = { type: 'object', 'x-wb-type': 'object', properties: { a: deep } };
    const r = await as('alice').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: deep });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('runVariablesSchema');
  });

  test('a plain member cannot change it (403); a published version is locked (409)', async () => {
    const v = await draft();
    expect((await as('bob').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: schema })).status).toBe(403);
    expect((await as('alice').get(`/v1/workflow-versions/${v}`)).body.version.runVariablesSchema).toBeNull();
    expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(200);
    const locked = await as('alice').patch(`/v1/workflow-versions/${v}`).send({ runVariablesSchema: schema });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('workflow_locked');
  });
});
