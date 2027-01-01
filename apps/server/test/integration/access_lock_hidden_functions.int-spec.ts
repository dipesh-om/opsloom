// D12: a function check or transform a member triggers reads the row AS THE MEMBER, so a column the row's state locks `hidden` is missing for it;
// a transition with `read_as: workflow` still reads the whole row. The check says what it saw in its message; the transform writes what it saw
// into a column the test then reads as the manager. Fixture copied from transition_read_as_bindings.int-spec.ts.
import type { NamedCheck, TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const SECRET = 'S1';
const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const checkOut: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } },
  required: ['ok'],
};
const copyOut: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { copy: { type: 'string', 'x-wb-type': 'text' } }, required: ['copy'] };
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] a function the member triggers reads the row as the member (D12)', () => {
  jest.setTimeout(300_000);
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

  const publishFn = async (code: string, output: TypeSchema, test: { input: unknown; expect: unknown }): Promise<string> => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: name('fn_lock'), name: 'lock' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: output, code, tests: [{ name: 't', ...test }] })).status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    return f.id;
  };

  /** A bound table (code, secret, copy_of), the `start` state hiding `secret`, one `finish` transition guarded or transformed by a function over the `row` binding. */
  const fixture = async (readAs: 'actor' | 'workflow', kind: 'check' | 'transform' | 'leak') => {
    const bound = await makeTable(ws, 'alice', name('locked_rows'), [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' }), colReq('text', { key: 'copy_of' })]);
    const bindings = [{ name: 'row', kind: 'row' as const, table: bound.key }];
    const fn =
      kind === 'leak'
        ? await publishFn("(i) => ({ ok: false, message: 'the secret is ' + String(i.row.values?.secret ?? 'MISSING') })", checkOut, { input: { row: { values: { secret: SECRET } } }, expect: { ok: false, message: 'the secret is S1' } })
        : kind === 'check'
        ? await publishFn("(i) => ({ ok: i.row.values?.secret === 'S1', message: 'saw ' + String(i.row.values?.secret ?? 'MISSING') })", checkOut, { input: { row: { values: { secret: SECRET } } }, expect: { ok: true, message: 'saw S1' } })
        : await publishFn("(i) => ({ copy: String(i.row.values?.secret ?? 'MISSING') })", copyOut, { input: { row: { values: { secret: SECRET } } }, expect: { copy: SECRET } });
    const ref = { functionId: fn, versionId: null, bindings };
    const check = { key: 'sees_secret', label: 'Sees the secret', function: ref, message: 'The check did not see the value', severity: 'block' } as NamedCheck;
    const wf = (
      await makeWorkflow(ws, 'alice', {
        key: name('lock_wf'),
        states: [st('start', 'initial'), st('done', 'final')],
        transitions: [
          { key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done', readAs, ...(kind !== 'transform' ? { checks: [check] } : { transforms: [{ key: 'copy', function: ref, map: { copy: { column: 'copy_of' } } }] }) },
        ],
        binding: { tableId: bound.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
      })
    ).workflowId;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.transitions set allowed_roles = '{member}' where workspace_id = $1 and key = 'finish' and version_id = (select published_version_id from public.workflows where id = $2)`, [ws, wf]);
      await c.query('commit');
    } finally {
      c.release();
    }
    await setGrant(ws, bound.id, 'member', ['view', 'create', 'edit']);
    for (const key of ['code', 'secret', 'copy_of']) await setColumnLevel(ws, bound.id, key, 'member', 'edit');
    const secretId = bound.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${wf}/state-locks`).send([{ stateKey: 'start', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    const run = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {}, createRow: { code: 'd1', secret: SECRET } });
    expect(run.status).toBe(201);
    const run0 = run.body as { id: string; rowId?: string };
    return { runId: run0.id, tableId: bound.id };
  };
  const fire = (runId: string) => as('bob').post(`/v1/runs/${runId}/transitions/finish`).send({ input: {} });
  const copyOf = async (tableId: string): Promise<unknown> => ((await as('alice').get(`/v1/tables/${tableId}/rows`)).body.rows as { values: Record<string, unknown> }[])[0]!.values.copy_of;

  test('a member\'s check sees no value for the locked column: it answers false and says it saw nothing', async () => {
    const { runId } = await fixture('actor', 'check');
    const r = await fire(runId);
    expect([r.status, r.body.code]).toEqual([422, 'checks_failed']);
    expect(JSON.stringify(r.body)).toContain('saw MISSING');
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });

  test('under read_as: workflow the same check still sees the value and passes', async () => {
    const { runId } = await fixture('workflow', 'check');
    const r = await fire(runId);
    expect([r.status, r.body.code]).toEqual([200, undefined]);
  });

  test('under read_as: workflow a failing check does not quote the hidden value into the member\'s own 422: the check\'s own message stands', async () => {
    const { runId } = await fixture('workflow', 'leak');
    const r = await fire(runId);
    expect([r.status, r.body.code]).toEqual([422, 'checks_failed']);
    expect(JSON.stringify(r.body)).toContain('The check did not see the value');
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });

  test('the manager (exempt from state locks) still gets the function\'s own message', async () => {
    const { runId } = await fixture('workflow', 'leak');
    const r = await as('alice').post(`/v1/runs/${runId}/transitions/finish`).send({ input: {} });
    expect([r.status, r.body.code]).toEqual([422, 'checks_failed']);
    expect(JSON.stringify(r.body)).toContain('the secret is S1');
  });

  test('a member\'s transform computes on a missing value and writes that (the case the warning exists for)', async () => {
    const { runId, tableId } = await fixture('actor', 'transform');
    expect((await fire(runId)).status).toBe(200);
    expect(await copyOf(tableId)).toBe('MISSING');
  });

  test('under read_as: workflow the transform sees the value and writes it', async () => {
    const { runId, tableId } = await fixture('workflow', 'transform');
    expect((await fire(runId)).status).toBe(200);
    expect(await copyOf(tableId)).toBe(SECRET);
  });
  test('a START check (always read_as workflow) does not quote a hidden cell of an existing row into the starter\'s 422; the manager still gets the function\'s message', async () => {
    const bound = await makeTable(ws, 'alice', name('start_rows'), [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })]);
    const fnId = await publishFn("(i) => ({ ok: false, message: 'START ' + String(i.row.values?.secret ?? 'MISSING') })", checkOut, { input: { row: { values: { secret: SECRET } } }, expect: { ok: false, message: 'START S1' } });
    const startCheck = { key: 'start_leak', label: 'Start leak', function: { functionId: fnId, versionId: null, bindings: [{ name: 'row', kind: 'row' as const, table: bound.key }] }, message: 'The start check refused', severity: 'block' } as NamedCheck;
    const wf = (
      await makeWorkflow(ws, 'alice', {
        key: name('start_wf'),
        states: [st('start', 'initial'), st('done', 'final')],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        binding: { tableId: bound.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', startChecks: [startCheck] },
      })
    ).workflowId;
    await setGrant(ws, bound.id, 'member', ['view', 'create', 'edit']);
    for (const key of ['code', 'secret']) await setColumnLevel(ws, bound.id, key, 'member', 'edit');
    const secretId = bound.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${wf}/state-locks`).send([{ stateKey: 'start', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${wf}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const row = await as('alice').post(`/v1/tables/${bound.id}/rows`).send({ values: { code: 's1', secret: SECRET } });
    expect(row.status).toBe(201);
    const rowId = (row.body.row ?? row.body).id as string;
    const member = await as('bob').post(`/v1/workflows/${wf}/runs`).send({ input: {}, rowRef: { tableId: bound.id, rowId } });
    expect([member.status, member.body.code]).toEqual([422, 'checks_failed']);
    expect(JSON.stringify(member.body)).toContain('The start check refused');
    expect(JSON.stringify(member.body)).not.toContain(SECRET);
    const manager = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {}, rowRef: { tableId: bound.id, rowId } });
    expect([manager.status, manager.body.code]).toEqual([422, 'checks_failed']);
    expect(JSON.stringify(manager.body)).toContain('START S1');
  });

  test('a START check that THROWS quoting the hidden cell: the starter sees no raw text either', async () => {
    const bound = await makeTable(ws, 'alice', name('start_throw'), [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })]);
    const fnId = await publishFn("(i) => { if (i.row.values?.secret === 'S1') throw new Error('boom reading ' + i.row.values.secret); return { ok: true }; }", checkOut, { input: { row: { values: { secret: 'other' } } }, expect: { ok: true } });
    const startCheck = { key: 'start_throw', label: 'Start throw', function: { functionId: fnId, versionId: null, bindings: [{ name: 'row', kind: 'row' as const, table: bound.key }] }, message: 'The start check refused', severity: 'block' } as NamedCheck;
    const wf = (
      await makeWorkflow(ws, 'alice', {
        key: name('start_wf_t'),
        states: [st('start', 'initial'), st('done', 'final')],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        binding: { tableId: bound.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', startChecks: [startCheck] },
      })
    ).workflowId;
    await setGrant(ws, bound.id, 'member', ['view', 'create', 'edit']);
    for (const key of ['code', 'secret']) await setColumnLevel(ws, bound.id, key, 'member', 'edit');
    const secretId = bound.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${wf}/state-locks`).send([{ stateKey: 'start', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${wf}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const row = await as('alice').post(`/v1/tables/${bound.id}/rows`).send({ values: { code: 't1', secret: SECRET } });
    expect(row.status).toBe(201);
    const rowId = (row.body.row ?? row.body).id as string;
    const member = await as('bob').post(`/v1/workflows/${wf}/runs`).send({ input: {}, rowRef: { tableId: bound.id, rowId } });
    expect([member.status, member.body.code]).toEqual([422, 'checks_failed']);
    expect(JSON.stringify(member.body)).not.toContain(SECRET);
    expect(JSON.stringify(member.body)).not.toContain('boom reading');
  });

});
