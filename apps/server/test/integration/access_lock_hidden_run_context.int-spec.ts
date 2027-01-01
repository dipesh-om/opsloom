// The run context holds what a transform wrote. A `read_as: workflow` transform reads the whole row, so it can copy a column the row's state
// hides into `run:` context; the run detail and the cancel response must not hand that to a member (they are the ones who start and cancel it).
import type { TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const SECRET = 'CTXSECRET-4471';
const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const copyOut: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { copy: { type: 'string', 'x-wb-type': 'text' } }, required: ['copy'] };
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] the run context does not carry a state-hidden cell to a member', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  const wfs: Record<string, string> = {};

  const start = async (user: 'alice' | 'bob', readAs: 'workflow' | 'actor' = 'workflow'): Promise<string> => {
    const wf = wfs[readAs]!;
    const run = await as(user).post(`/v1/workflows/${wf}/runs`).send({ input: {}, createRow: { code: 'c1', secret: SECRET } });
    expect(run.status).toBe(201);
    const id = (run.body as { id: string }).id;
    const fired = await as(user).post(`/v1/runs/${id}/transitions/go`).send({ input: {} });
    expect(fired.status).toBe(200);
    return id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'fn_ctx', name: 'ctx' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    expect(
      (await as('alice').put(`/v1/function-versions/${d.id}`).send({
        inputSchema: obj,
        outputSchema: copyOut,
        code: "(i) => ({ copy: String(i.row.values?.secret ?? 'MISSING') })",
        tests: [{ name: 't', input: { row: { values: { secret: SECRET } } }, expect: { copy: SECRET } }],
      })).status,
    ).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    for (const readAs of ['workflow', 'actor'] as const) {
      const bound = await makeTable(ws, 'alice', `run_ctx_rows_${readAs}`, [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })]);
      const ref = { functionId: f.id, versionId: null, bindings: [{ name: 'row', kind: 'row' as const, table: bound.key }] };
      wfs[readAs] = (
        await makeWorkflow(ws, 'alice', {
          key: `run_ctx_wf_${readAs}`,
          states: [st('start', 'initial'), st('mid', 'normal'), st('done', 'final')],
          transitions: [
            { key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'mid', readAs, transforms: [{ key: 'copy', function: ref, map: { copy: { run: 'leak' } } }] },
            { key: 'finish', name: 'Finish', fromStateKey: 'mid', toStateKey: 'done' },
          ],
          binding: { tableId: bound.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
        })
      ).workflowId;
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query('set local session_replication_role = replica');
        await c.query(`update public.transitions set allowed_roles = '{member}' where workspace_id = $1 and key in ('go', 'finish') and version_id = (select published_version_id from public.workflows where id = $2)`, [ws, wfs[readAs]]);
        await c.query('commit');
      } finally {
        c.release();
      }
      // the member starts (and so may cancel) its own runs
      expect((await as('alice').put(`/v1/workflows/${wfs[readAs]}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
      await setGrant(ws, bound.id, 'member', ['view', 'create', 'edit']);
      for (const key of ['code', 'secret']) await setColumnLevel(ws, bound.id, key, 'member', 'edit');
      const secretId = bound.columns.find((c) => c.key === 'secret')!.id;
      expect(
        (await as('alice').put(`/v1/workflows/${wfs[readAs]}/state-locks`).send([{ stateKey: 'start', columnId: secretId, level: 'hidden' }, { stateKey: 'mid', columnId: secretId, level: 'hidden' }])).status,
      ).toBe(200);
    }
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the run detail: the manager reads the context the transform wrote, the member who started the run does not', async () => {
    const own = await start('alice');
    expect(JSON.stringify((await as('alice').get(`/v1/runs/${own}`)).body.context)).toContain(SECRET);
    const mine = await start('bob');
    const member = await as('bob').get(`/v1/runs/${mine}`);
    expect(member.status).toBe(200);
    expect(JSON.stringify(member.body)).not.toContain(SECRET);
  });

  test('the cancel response: the manager gets the context back, the member does not', async () => {
    const own = await start('alice');
    const cancelled = await as('alice').post(`/v1/runs/${own}/cancel`).send({});
    expect([cancelled.status, JSON.stringify(cancelled.body)]).toEqual([200, expect.stringContaining(SECRET)]);
    const mine = await start('bob');
    const member = await as('bob').post(`/v1/runs/${mine}/cancel`).send({});
    expect(member.status).toBe(200);
    expect(JSON.stringify(member.body)).not.toContain(SECRET);
  });

  test('read_as: actor too: a transform the manager fired copied the cell as the manager, and another member reading the run gets an empty context', async () => {
    const own = await start('alice', 'actor');
    expect(JSON.stringify((await as('alice').get(`/v1/runs/${own}`)).body.context)).toContain(SECRET);
    const member = await as('bob').get(`/v1/runs/${own}`);
    expect(member.status).toBe(200);
    expect(JSON.stringify(member.body)).not.toContain(SECRET);
  });
});
