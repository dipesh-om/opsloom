// A `read_as: workflow` transition reads the tables its checks' Functions bind (lookup/query/schema) as the workflow, the
// same tables publish already gates (manage) and audits (workflow.read_as): a guard such as "no open request for this
// driver" counts every row, whatever the acting user's own row scope or grant. Without read_as it stays the acting user's read.
import type { NamedCheck, TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { adminClient, adminSql } from '../support/db';
import { dataSchemaOf } from '../support/physical';

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const checkOut: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } },
  required: ['ok'],
};
const SECRET = 'S3CR3T-CELL';
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[workflows] transition checks read their bound tables as the workflow under read_as: workflow', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;
  const name = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A function that passes only when it sees the 2 rows of the lookup table. */
  const countFn = async (): Promise<string> => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: name('fn_open'), name: 'open' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    const code = "(i) => ({ ok: i.open.length === 0, message: 'open rows: ' + i.open.length })";
    expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code, tests: [{ name: 't', input: { open: [] }, expect: { ok: true, message: 'open rows: 0' } }] })).status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    return f.id;
  };

  /** A function that always fails and quotes the first lookup row's hidden `secret` cell in its message. */
  const secretFn = async (): Promise<string> => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: name('fn_secret'), name: 'secret' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    const code = "(i) => ({ ok: false, message: 'cell ' + (i.open.length > 0 ? i.open[0].values.secret : 'none') })";
    expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code, tests: [{ name: 't', input: { open: [] }, expect: { ok: false, message: 'cell none' } }] })).status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    return f.id;
  };

  /** A run on a bound table, one `finish` transition guarded by the function over `lookupKey`; bob may view the bound table but not the lookup table. */
  const fixture = async (readAs: 'actor' | 'workflow', as_: 'check' | 'transform' = 'check', o: { lookupGrant?: ('view' | 'create' | 'manage')[]; secret?: boolean } = {}) => {
    const fn = o.secret ? await secretFn() : await countFn();
    const lookupKey = name('open_requests');
    const lookup = (await makeTable(ws, 'alice', lookupKey, [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })])).id;
    expect((await as('alice').post(`/v1/tables/${lookup}/rows`).send({ values: { code: 'r1', secret: SECRET } })).status).toBe(201);
    await setGrant(ws, lookup, 'member', o.lookupGrant ?? ['create']); // by default a grant without view: bob cannot read it himself
    if (o.lookupGrant) await setColumnLevel(ws, lookup, 'secret', 'member', 'hidden'); // a manager's grant lets bob view the table, but the column is hidden from members
    const ref = { functionId: fn, versionId: null, bindings: [{ name: 'open', kind: 'query' as const, table: lookupKey }] };
    const check = { key: 'no_open', label: 'No open request', function: ref, message: 'There is an open request', severity: 'block' } as NamedCheck;
    const bound = (await makeTable(ws, 'alice', name('drivers'), [colReq('text', { key: 'code' })])).id;
    const wf = (
      await makeWorkflow(ws, 'alice', {
        key: name('close_wf'),
        states: [st('start', 'initial'), st('done', 'final')],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done', readAs, ...(as_ === 'check' ? { checks: [check] } : { transforms: [{ key: 'read_open', function: ref, map: {} }] }) }],
        binding: { tableId: bound, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
      })
    ).workflowId;
    // the published graph is locked: the transition's roles are set the way the pipeline spec does
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.transitions set allowed_roles = '{member}' where workspace_id = $1 and key = 'finish' and version_id = (select published_version_id from public.workflows where id = $2)`, [ws, wf]);
      await c.query('commit');
    } finally {
      c.release();
    }
    await setGrant(ws, bound, 'member', ['view', 'create', 'edit']);
    await setColumnLevel(ws, bound, 'code', 'member', 'edit');
    if (!o.lookupGrant) expect((await as('bob').get(`/v1/tables/${lookup}/rows`)).status).toBe(404);
    const run = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {}, createRow: { code: 'd1' } });
    expect(run.status).toBe(201);
    return { runId: (run.body as { id: string }).id, lookup };
  };
  const fire = (runId: string) => as('bob').post(`/v1/runs/${runId}/transitions/finish`).send({ input: {} });

  test('read_as workflow: the guard counts the rows the actor cannot see, so it refuses (not "could not run") with the check message, not the function message: bob does not manage the lookup table, so the function message could quote a cell it hides', async () => {
    const { runId } = await fixture('workflow');
    const r = await fire(runId);
    expect([r.status, r.body.code]).toEqual([422, 'checks_failed']);
    expect(r.body.details.failures[0].message).toBe('There is an open request'); // ACCESS-LOCK-HIDDEN-FUNCTION-CHECK-OTHER-TABLE-MESSAGE: not 'open rows: 1'
  });

  test('read_as workflow: a hidden cell of the lookup table is not quoted in the 422 of a non-manager (ACCESS-LOCK-HIDDEN-FUNCTION-CHECK-OTHER-TABLE-MESSAGE)', async () => {
    const { runId } = await fixture('workflow', 'check', { secret: true });
    const r = await fire(runId);
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    expect(r.body.details.failures[0].message).toBe('There is an open request');
  });

  test('read_as workflow: a manager of the lookup table keeps the function message (the cell is hidden from members, not from the manager)', async () => {
    const { runId } = await fixture('workflow', 'check', { secret: true, lookupGrant: ['view', 'manage'] });
    const r = await fire(runId);
    expect(r.status).toBe(422);
    expect(r.body.details.failures[0].message).toBe('cell ' + SECRET);
  });

  test('read_as workflow: when nothing is open the transition passes for an actor without view on the table', async () => {
    const { runId, lookup } = await fixture('workflow');
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [lookup]);
    await adminSql(`delete from ${dataSchemaOf(ws)}."${x.physical_name}"`);
    const r = await fire(runId);
    expect([r.status, r.body.code]).toEqual([200, undefined]);
  });

  test('a transform on the same bound table stays actor-read even under read_as workflow (it writes what it reads)', async () => {
    const { runId } = await fixture('workflow', 'transform');
    const r = await fire(runId);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('function_error');
    expect(r.body.message).toContain('could not run');
  });

  test('read_as actor (default): the same guard runs as bob, who cannot read the table, and cannot run (unchanged)', async () => {
    const { runId } = await fixture('actor');
    const r = await fire(runId);
    expect(r.status).toBe(422);
    expect(r.body.details.failures[0].message).toContain('could not run');
  });
});
