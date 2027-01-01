// Track D Task 12b (part B): start checks on every start path, the `on_create` hook in the insert's transaction, start
// effects, and `PATCH /v1/workflow-versions/:id`.
import { randomUUID } from 'node:crypto';
import type { CommitEffect, NamedCheck, PipelineStepResult, RunDTO, TypeSchema } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';
import { StartRunService } from '../../src/modules/engine/pipeline/start-run.service';
import { ROW_CREATE_HOOK, RowCreateHookBinding } from '../../src/modules/rows/ports';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';
import { dataSchemaOf } from '../support/physical';

const check = (key: string, rule: object, severity: 'block' | 'warn' = 'block'): NamedCheck => ({ key, label: key, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity });
const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const checkOut: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } },
  required: ['ok'],
};
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const STATES = [st('start', 'initial'), st('done', 'final')];
const FINISH = [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }];
const codesOf = (r: { body: { details?: { problems?: { code: string }[] } } }): string[] => (r.body.details?.problems ?? []).map((x) => x.code);

describe('[workflows] start checks, on_create and start effects', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;
  let wbBase: string | null = null;

  const name = (base: string): string => `${base}_${++n}`;
  const phys = async (tableId: string): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const count = async (tableId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from ${await phys(tableId)}`))[0].n);
  const runsOf = async (workflowId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from workflow_runs where workflow_id = $1`, [workflowId]))[0].n);
  const eventsOf = (type: string) => adminSql<{ source: string; payload: { workflowId: string; failures: { key: string }[] }; table_id: string | null; row_id: string | null }>(`select source, payload, table_id, row_id from events where workspace_id = $1 and type = $2 order by created_at, id`, [ws, type]);
  const wbSnapshot = async (): Promise<number> => {
    wbBase ??= (await adminSql<{ m: string }>(`select coalesce(max(id::text), '00000000-0000-0000-0000-000000000000') as m from public.queue_outbox where queue = 'wb_events' and message ->> 'workspaceId' = $1`, [ws]))[0].m as unknown as string;
    return Number((await adminSql<{ n: string }>(`select count(*) as n from public.queue_outbox where queue = 'wb_events' and message ->> 'workspaceId' = $1 and id > $2::uuid`, [ws, wbBase]))[0].n);
  };
  const statusColOf = async (tableId: string, key = 'stage'): Promise<string> => ((await as('alice').get(`/v1/tables/${tableId}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === key)!.id;
  const stepsOfStart = async (runId: string): Promise<PipelineStepResult[]> => (await adminSql<{ steps: PipelineStepResult[] | null }>(`select steps from run_history where run_id = $1 and kind = 'start'`, [runId]))[0].steps ?? [];
  const valueOf = async (tableId: string, rowId: string, key: string): Promise<unknown> => ((await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`)).body as { row: { values: Record<string, unknown> } }).row.values[key];
  const postRow = (tableId: string, values: Record<string, unknown>) => as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
  const queueInvoke = (invokerId: string, key: string, payload: Record<string, unknown>) =>
    t.app.get(DbService).withWorker(ws, `t12b-${randomUUID()}`, (tx) =>
      t.app.get(EngineJobsService).queue(tx, { workspaceId: ws, kind: 'invoke', idempotencyKey: key, payload: { invokerId, payload }, rootRunId: null, depth: 1 }),
    );
  const invoker = async (workflowId: string, mode: string, tableId: string | null, mapping: Record<string, unknown> | null, kind = 'event'): Promise<string> =>
    (
      await adminSql<{ id: string }>(`insert into public.invokers (workspace_id, workflow_id, kind, mode, config, input_mapping, table_id) values ($1, $2, $6, $3, '{}'::jsonb, $4::jsonb, $5) returning id`, [
        ws,
        workflowId,
        mode,
        mapping === null ? null : JSON.stringify(mapping),
        tableId,
        kind,
      ])
    )[0].id;
  const jobOf = async (key: string) => (await adminSql<{ status: string; result: Record<string, unknown> }>(`select status, result from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, key]))[0];

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('on_create', () => {
    let requests: string;
    let wf: string;
    beforeAll(async () => {
      requests = (await makeTable(ws, 'alice', 'requests', [colReq('text', { key: 'code' }), colReq('number', { key: 'amount' })])).id;
      wf = (
        await makeWorkflow(ws, 'alice', {
          key: 'req_wf',
          states: STATES,
          transitions: FINISH,
          binding: {
            tableId: requests,
            statusColumn: { key: 'stage', label: 'Stage' },
            startPolicy: 'on_create',
            startChecks: [check('amount_ok', { '<': [{ var: 'row.amount' }, 1000] }), check('big', { '<': [{ var: 'row.amount' }, 500] }, 'warn')],
          },
        })
      ).workflowId;
    });

    test('the ROW_CREATE_HOOK is bound exactly once, to the engine', () => {
      const binding = t.app.get(RowCreateHookBinding);
      expect(binding.isBound()).toBe(true);
      expect(t.app.get(ROW_CREATE_HOOK)).toBe(binding.hook);
      expect(() => binding.bind(async () => {})).toThrow(/bound exactly once/);
    });

    test('a blocking start check refuses the row create: 422 checks_failed, no row, no run, no events, queue unchanged', async () => {
      await wbSnapshot();
      const evBefore = Number((await adminSql<{ n: string }>(`select count(*) as n from events where workspace_id = $1`, [ws]))[0].n);
      const before = await wbSnapshot();
      const r = await postRow(requests, { code: 'R-BAD', amount: 999999 });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('checks_failed');
      expect(r.body.details.failures.map((f: { key: string }) => f.key)).toEqual(['amount_ok']);
      expect(await count(requests)).toBe(0);
      expect(await runsOf(wf)).toBe(0);
      expect(Number((await adminSql<{ n: string }>(`select count(*) as n from events where workspace_id = $1`, [ws]))[0].n)).toBe(evBefore);
      expect(await wbSnapshot()).toBe(before);
    });

    test('a passing check: the row and its run exist together, the status is the initial state, the start history records the checks', async () => {
      const r = await postRow(requests, { code: 'R-OK', amount: 100 });
      expect(r.status).toBe(201);
      const id = (r.body as { id: string }).id;
      expect(await valueOf(requests, id, 'stage')).toBe('start');
      const runs = await adminSql<{ id: string; status: string; started_by: string | null }>(`select id, status, started_by from workflow_runs where workflow_id = $1 and row_id = $2`, [wf, id]);
      expect(runs).toHaveLength(1);
      expect(runs[0].started_by).toBe(SEED.users.alice);
      expect((await stepsOfStart(runs[0].id)).map((s) => `${s.stage}:${s.status}`)).toEqual(['checks:passed']);
      // the response already carries the status the hook wrote
      expect((r.body as { values: Record<string, unknown> }).values.stage).toBe('start');
    });

    test('row events of an on_create row: row.created is published, and no row.updated for the status write ahead of it (S3)', async () => {
      const table = (await makeTable(ws, 'alice', name('evord'), [colReq('text', { key: 'code' })])).id;
      const w = (await makeWorkflow(ws, 'alice', { key: name('evord_wf'), states: STATES, transitions: FINISH, binding: { tableId: table, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create' } })).workflowId;
      await invoker(w, 'start', table, null, 'row_updated'); // an enabled row_updated invoker makes the table publish row.updated events
      const r = await postRow(table, { code: 'ord' });
      expect(r.status).toBe(201);
      const id = (r.body as { id: string }).id;
      const msgs = await adminSql<{ kind: string }>(`select message ->> 'kind' as kind from public.queue_outbox where queue = 'wb_events' and message ->> 'workspaceId' = $1 and message -> 'payload' ->> 'rowId' = $2 order by id`, [ws, id]);
      const kinds = msgs.map((m) => m.kind);
      expect(kinds).toContain('row.created');
      expect(kinds.indexOf('row.updated') === -1 || kinds.indexOf('row.updated') > kinds.indexOf('row.created')).toBe(true);
      expect(await valueOf(table, id, 'stage')).toBe('start');
    });

    test('a warning is recorded as a warned step on the start history entry and does not block', async () => {
      const r = await postRow(requests, { code: 'R-WARN', amount: 700 });
      expect(r.status).toBe(201);
      const [run] = await adminSql<{ id: string }>(`select id from workflow_runs where workflow_id = $1 and row_id = $2`, [wf, (r.body as { id: string }).id]);
      const steps = await stepsOfStart(run.id);
      expect(steps).toHaveLength(1);
      expect(steps[0]).toMatchObject({ stage: 'checks', status: 'warned' });
      expect(steps[0].message).toContain('big');
    });

    test('an invoker create_row_and_start on an on_create-bound table starts exactly one run (no double start)', async () => {
      const inv = await invoker(wf, 'create_row_and_start', requests, { code: '$.payload.code', amount: '$.payload.amount' });
      const key = `dbl-${randomUUID()}`;
      await queueInvoke(inv, key, { code: 'R-INV', amount: 10 });
      await drainQueue('wb_jobs');
      await drainQueue('wb_jobs');
      const job = await jobOf(key);
      expect(job.status).toBe('done');
      expect(job.result.refused).toBeUndefined();
      const runs = await adminSql<{ id: string }>(`select id from workflow_runs where workflow_id = $1 and row_id = $2`, [wf, job.result.rowId]);
      expect(runs).toHaveLength(1);
      expect(runs[0].id).toBe(job.result.runId);
    });

    test('the user start of a createRow on an on_create-bound table does not double start either', async () => {
      const r = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {}, createRow: { code: 'R-CR', amount: 5 } });
      expect(r.status).toBe(201);
      expect(await runsOf(wf)).toBeGreaterThan(0);
      const rowId = (r.body as RunDTO).rowId as string;
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1 and row_id = $2`, [wf, rowId])).length).toBe(1);
    });

    test('an invoker create_row_and_start whose check refuses: start_refused event, no row, no run, the job is done', async () => {
      const inv = await invoker(wf, 'create_row_and_start', requests, { code: '$.payload.code', amount: '$.payload.amount' }, 'row_created');
      const rowsBefore = await count(requests);
      const runsBefore = await runsOf(wf);
      const key = `ref-${randomUUID()}`;
      await queueInvoke(inv, key, { code: 'R-REF', amount: 5000 });
      await drainQueue('wb_jobs');
      await drainQueue('wb_jobs');
      const job = await jobOf(key);
      expect(job.status).toBe('done');
      expect(job.result).toMatchObject({ refused: true, mode: 'create_row_and_start' });
      expect(job.result.runId).toBeUndefined();
      expect(await count(requests)).toBe(rowsBefore);
      expect(await runsOf(wf)).toBe(runsBefore);
      const ev = (await eventsOf('start_refused')).filter((e) => e.payload.workflowId === wf);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ source: 'row', table_id: requests, row_id: null });
      expect(ev[0].payload.failures.map((f) => f.key)).toEqual(['amount_ok']);
    });
  });

  describe('on_create with a function start check (B1)', () => {
    const publishedFunction = async (key: string, code: string, expectOut: Record<string, unknown>): Promise<string> => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key })).body as { id: string };
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
      expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code, tests: [{ name: 't', input: {}, expect: expectOut }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      return f.id;
    };
    const fnCheck = (functionId: string): NamedCheck => ({ key: 'f', label: 'f', function: { functionId, versionId: null, bindings: [] }, message: 'no', severity: 'block' }) as NamedCheck;

    test('a passing function check lets the row create through (201); a failing one is 422 checks_failed with the function message', async () => {
      const okFn = await publishedFunction(name('fn_ok'), '(i) => ({ ok: true })', { ok: true });
      const badFn = await publishedFunction(name('fn_bad'), "(i) => ({ ok: false, message: 'the function says no' })", { ok: false, message: 'the function says no' });
      const okTable = (await makeTable(ws, 'alice', name('fnok'), [colReq('text', { key: 'code' })])).id;
      const okWf = (await makeWorkflow(ws, 'alice', { key: name('fnok_wf'), states: STATES, transitions: FINISH, binding: { tableId: okTable, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', startChecks: [fnCheck(okFn)] } })).workflowId;
      const r = await postRow(okTable, { code: 'A' });
      expect(r.status).toBe(201);
      expect(await runsOf(okWf)).toBe(1);
      // createRow paths: the same
      expect((await as('alice').post(`/v1/workflows/${okWf}/runs`).send({ input: {}, createRow: { code: 'B' } })).status).toBe(201);

      const badTable = (await makeTable(ws, 'alice', name('fnbad'), [colReq('text', { key: 'code' })])).id;
      const badWf = (await makeWorkflow(ws, 'alice', { key: name('fnbad_wf'), states: STATES, transitions: FINISH, binding: { tableId: badTable, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', startChecks: [fnCheck(badFn)] } })).workflowId;
      const no = await postRow(badTable, { code: 'A' });
      expect(no.status).toBe(422);
      expect(no.body.code).toBe('checks_failed');
      expect(no.body.details.failures[0].message).toBe('the function says no');
      expect(no.body.details.failures[0].message).not.toContain('could not run');
      expect(await count(badTable)).toBe(0);
      expect(await runsOf(badWf)).toBe(0);
    });
  });

  describe('function start check sees the row being created (pendingRow)', () => {
    test('a row binding reads the inserted values at creation (on_create and createRow); a mismatch refuses and leaves no row', async () => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: name('fn_row'), name: 'row' })).body as { id: string };
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
      const rowIn: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
      const code = "(i) => ({ ok: !!i.row && i.row.values.code === 'GOOD', message: 'row was ' + (i.row ? i.row.values.code : 'missing') })";
      expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: rowIn, outputSchema: checkOut, code, tests: [{ name: 't', input: { row: { values: { code: 'GOOD' } } }, expect: { ok: true, message: 'row was GOOD' } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      const tableKey = name('fnrow');
      const check = { key: 'f', label: 'f', function: { functionId: f.id, versionId: null, bindings: [{ name: 'row', kind: 'row', table: tableKey }] }, message: 'no', severity: 'block' } as NamedCheck;
      const table = (await makeTable(ws, 'alice', tableKey, [colReq('text', { key: 'code' })])).id;
      const wf = (await makeWorkflow(ws, 'alice', { key: name('fnrow_wf'), states: STATES, transitions: FINISH, binding: { tableId: table, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', startChecks: [check] } })).workflowId;
      expect((await postRow(table, { code: 'GOOD' })).status).toBe(201);
      const bad = await postRow(table, { code: 'BAD' });
      expect(bad.status).toBe(422);
      expect(bad.body.details.failures[0].message).toBe('row was BAD');
      expect((await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {}, createRow: { code: 'GOOD' } })).status).toBe(201);
      const badCr = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {}, createRow: { code: 'NOPE' } });
      expect(badCr.status).toBe(422);
      expect(badCr.body.details.failures[0].message).toBe('row was NOPE');
      expect(await count(table)).toBe(2);
    });

    test('a starter without view on the bound table passes or fails on its DATA, not on not_found (read as the workflow)', async () => {
      const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: name('fn_lift'), name: 'lift' })).body as { id: string };
      const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
      const code = "(i) => ({ ok: i.all.length === 2, message: 'saw ' + i.all.length })";
      expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code, tests: [{ name: 't', input: { all: [1, 2] }, expect: { ok: true, message: 'saw 2' } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
      const lookupKey = name('lift_data');
      const lookup = (await makeTable(ws, 'alice', lookupKey, [colReq('text', { key: 'code' })])).id;
      expect((await postRow(lookup, { code: 'a' })).status).toBe(201);
      expect((await postRow(lookup, { code: 'b' })).status).toBe(201);
      const check = { key: 'f', label: 'f', function: { functionId: f.id, versionId: null, bindings: [{ name: 'all', kind: 'query', table: lookupKey }] }, message: 'no', severity: 'block' } as NamedCheck;
      const bound = (await makeTable(ws, 'alice', name('lift_bound'), [colReq('text', { key: 'code' })])).id;
      await makeWorkflow(ws, 'alice', { key: name('lift_wf'), states: STATES, transitions: FINISH, binding: { tableId: bound, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', startChecks: [check] } });
      await setGrant(ws, bound, 'member', ['view', 'create']);
      await setColumnLevel(ws, bound, 'code', 'member', 'edit');
      // bob cannot read the data table himself ...
      await setGrant(ws, lookup, 'member', ['create']); // a grant without view overrides the module default
      expect((await as('bob').get(`/v1/tables/${lookup}/rows`)).status).toBe(404);
      // ... yet the check reads it as the workflow: it sees both rows and passes
      const first = await as('bob').post(`/v1/tables/${bound}/rows`).send({ values: { code: 'x' } });
      expect([first.status, first.body.code, first.body.details]).toEqual([201, undefined, undefined]);
      // and when the data does not match, the refusal is the function's message, not "could not run" (not_found)
      expect((await postRow(lookup, { code: 'c' })).status).toBe(201);
      const no = await as('bob').post(`/v1/tables/${bound}/rows`).send({ values: { code: 'y' } });
      expect(no.status).toBe(422);
      // bob does not manage the lookup table, and the function's message could quote a cell it hides: he gets the check's own message (ACCESS-LOCK-HIDDEN-FUNCTION-CHECK-OTHER-TABLE-MESSAGE)
      expect(no.body.details.failures[0].message).toBe('no');
      // a manager of the lookup table keeps the function's message
      await setGrant(ws, lookup, 'member', ['view', 'create', 'manage']);
      const mgr = await as('bob').post(`/v1/tables/${bound}/rows`).send({ values: { code: 'z' } });
      expect(mgr.status).toBe(422);
      expect(mgr.body.details.failures[0].message).toBe('saw 3');
    });
  });

  describe('on_create start effect loops (B2)', () => {
    const selfLoop = (table: string): CommitEffect => ({ key: 'again', kind: 'create_row', table, values: { code: 'loop' } });
    const evCount = async (): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from events where workspace_id = $1`, [ws]))[0].n);
    const histCount = async (): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from run_history where workspace_id = $1`, [ws]))[0].n);
    /** An on_create workflow on `tableId`; its start effects are forced in afterwards (the API refuses a loop at save, which is B2(b)). */
    const onCreateWf = async (tableId: string, effects: CommitEffect[]): Promise<string> => {
      const { workflowId } = await makeWorkflow(ws, 'alice', { key: name('loop_wf'), states: STATES, transitions: FINISH, binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create' } });
      await adminSql(`update public.table_workflows set start_effects = $2::jsonb where workspace_id = $3 and workflow_id = $1`, [workflowId, JSON.stringify(effects), ws]);
      return workflowId;
    };
    const untouched = async (tables: string[], wfs: string[], snap: { rows: number[]; runs: number[]; ev: number; hist: number }): Promise<void> => {
      expect(await Promise.all(tables.map(count))).toEqual(snap.rows);
      expect(await Promise.all(wfs.map(runsOf))).toEqual(snap.runs);
      expect(await evCount()).toBe(snap.ev);
      expect(await histCount()).toBe(snap.hist);
    };

    test('an on_create start effect creating a row in its own table is refused with 422 invalid_definition (effect_cycle): terminates, nothing written', async () => {
      const table = (await makeTable(ws, 'alice', name('selfloop'), [colReq('text', { key: 'code' })])).id;
      const wf = await onCreateWf(table, [selfLoop(table)]);
      const snap = { rows: [0], runs: [0], ev: await evCount(), hist: await histCount() };
      const r = await postRow(table, { code: 'first' });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_definition');
      expect(codesOf(r)).toContain('effect_cycle');
      await untouched([table], [wf], snap);
    }, 20000);

    test('T1 -> T2 -> T1 through two on_create bindings is refused the same way', async () => {
      const t1 = (await makeTable(ws, 'alice', name('pp1'), [colReq('text', { key: 'code' })])).id;
      const t2 = (await makeTable(ws, 'alice', name('pp2'), [colReq('text', { key: 'code' })])).id;
      const w1 = await onCreateWf(t1, [{ key: 'to2', kind: 'create_row', table: t2, values: { code: 'x' } }]);
      const w2 = await onCreateWf(t2, [{ key: 'to1', kind: 'create_row', table: t1, values: { code: 'y' } }]);
      const snap = { rows: [0, 0], runs: [0, 0], ev: await evCount(), hist: await histCount() };
      const r = await postRow(t1, { code: 'first' });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_definition');
      expect(codesOf(r)).toContain('effect_cycle');
      await untouched([t1, t2], [w1, w2], snap);
    }, 20000);

    test('a chain of on_create starts deeper than 3 is effect_depth; nested starts that stay within the limits work', async () => {
      const ts: string[] = [];
      for (let i = 0; i < 6; i++) ts.push((await makeTable(ws, 'alice', name('chain'), [colReq('text', { key: 'code' })])).id);
      const wfs: string[] = [];
      for (let i = 0; i < 5; i++) wfs.push(await onCreateWf(ts[i], [{ key: 'next', kind: 'create_row', table: ts[i + 1], values: { code: `c${i}` } }]));
      const snap = { rows: [0, 0, 0, 0, 0, 0], runs: [0, 0, 0, 0, 0], ev: await evCount(), hist: await histCount() };
      const deep = await postRow(ts[0], { code: 'go' });
      expect(deep.status).toBe(422);
      expect(codesOf(deep)).toContain('effect_depth');
      await untouched(ts, wfs, snap);
      // ts[1] -> ts[2] -> ts[3] -> ts[4] -> ts[5] (no binding there): three nested starts, all committed together
      const ok = await postRow(ts[1], { code: 'go' });
      expect(ok.status).toBe(201);
      expect(await count(ts[5])).toBe(1);
      expect(await runsOf(wfs[3])).toBe(1);
    }, 30000);

    test('a start deeper than workspaces.max_invoke_depth is refused before any write (invalid_definition invoke_depth)', async () => {
      const ts: string[] = [];
      for (let i = 0; i < 4; i++) ts.push((await makeTable(ws, 'alice', name('dep'), [colReq('text', { key: 'code' })])).id);
      const wfs: string[] = [];
      for (let i = 0; i < 3; i++) wfs.push(await onCreateWf(ts[i], [{ key: 'next', kind: 'create_row', table: ts[i + 1], values: { code: `d${i}` } }]));
      await adminSql(`update public.workspaces set max_invoke_depth = 1 where id = $1`, [ws]);
      try {
        const r = await postRow(ts[0], { code: 'go' });
        expect(r.status).toBe(422);
        expect(r.body.code).toBe('invalid_definition');
        expect(codesOf(r)).toContain('invoke_depth');
        expect(await Promise.all(ts.map(count))).toEqual([0, 0, 0, 0]);
        expect(await Promise.all(wfs.map(runsOf))).toEqual([0, 0, 0]);
      } finally {
        await adminSql(`update public.workspaces set max_invoke_depth = 10 where id = $1`, [ws]);
      }
    }, 20000);

    test('nested start effects count against the parent effect limit (10)', async () => {
      const a = (await makeTable(ws, 'alice', name('cnt_a'), [colReq('text', { key: 'code' })])).id;
      const b = (await makeTable(ws, 'alice', name('cnt_b'), [colReq('text', { key: 'code' })])).id;
      const c = (await makeTable(ws, 'alice', name('cnt_c'), [colReq('text', { key: 'code' })])).id;
      const fan = (table: string, n: number): CommitEffect[] => Array.from({ length: n }, (_, i) => ({ key: `f${i}`, kind: 'create_row', table, values: { code: `x${i}` } }) as CommitEffect);
      // a's start: 1 effect (creates a b row); b's start: 10 effects (c rows) => 11 in the tree
      await onCreateWf(a, fan(b, 1));
      await onCreateWf(b, fan(c, 10));
      const r = await postRow(a, { code: 'go' });
      expect(r.status).toBe(422);
      expect(codesOf(r)).toContain('effect_limit');
      expect(await count(a)).toBe(0);
      expect(await count(b)).toBe(0);
      expect(await count(c)).toBe(0);
    }, 20000);

    test('binding save and publish report the cycle (effect_cycle): POST binding 422, /validate and publish name it', async () => {
      const table = (await makeTable(ws, 'alice', name('vloop'), [colReq('text', { key: 'code' })])).id;
      const refused = await as('alice').post(`/v1/tables/${table}/workflows`).send({ workflowKey: name('vloop_wf'), workflowName: 'V', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', restartPolicy: 'never', startEffects: [selfLoop(table)] });
      expect(refused.status).toBe(422);
      expect(codesOf(refused)).toContain('effect_cycle');
      const made = (await as('alice').post(`/v1/tables/${table}/workflows`).send({ workflowKey: name('vloop_wf'), workflowName: 'V', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', restartPolicy: 'never' })).body as { id: string; workflowId: string };
      const patch = await as('alice').patch(`/v1/table-workflows/${made.id}`).send({ startEffects: [selfLoop(table)] });
      expect(patch.status).toBe(422);
      expect(codesOf(patch)).toContain('effect_cycle');
      // forced in (a loop created through two workflows, each valid when saved): /validate and publish see it
      await adminSql(`update public.table_workflows set start_effects = $2::jsonb where workflow_id = $1`, [made.workflowId, JSON.stringify([selfLoop(table)])]);
      const draft = ((await as('alice').get(`/v1/workflows/${made.workflowId}`)).body as { draftVersionId: string }).draftVersionId;
      const report = await as('alice').post(`/v1/workflow-versions/${draft}/validate`);
      expect(report.body.problems.map((p: { code: string }) => p.code)).toContain('effect_cycle');
      const pub = await as('alice').post(`/v1/workflow-versions/${draft}/publish`);
      expect(pub.status).toBe(422);
      expect(codesOf(pub)).toContain('effect_cycle');
    });
  });

  describe('refusals across bindings (S9) and the after-commit callbacks of a rolled-back savepoint (S1)', () => {
    const jobById = async (key: string) => (await adminSql<{ id: string }>(`select id from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, key]))[0].id;
    const sysCtx = () => ({ workspaceId: ws, requestId: `t12b-${randomUUID()}`, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } });
    const AMOUNT_OK = check('amount_ok', { '<': [{ var: 'row.amount' }, 1000] });
    const bind = (tableId: string, statusKey: string, over: Record<string, unknown>) => ({ tableId, statusColumn: { key: statusKey, label: statusKey }, ...over });

    test('another workflow on_create refusing the created row is a refused start: start_refused event, job done, nothing kept; a redelivery replays the refusal without a new event', async () => {
      const table = (await makeTable(ws, 'alice', name('xrefuse'), [colReq('text', { key: 'code' }), colReq('number', { key: 'amount' })])).id;
      const starter = (await makeWorkflow(ws, 'alice', { key: name('xr_a'), states: STATES, transitions: FINISH, binding: bind(table, 'stage_a', {}) })).workflowId;
      const guard = (await makeWorkflow(ws, 'alice', { key: name('xr_b'), states: STATES, transitions: FINISH, binding: bind(table, 'stage_b', { startPolicy: 'on_create', startChecks: [AMOUNT_OK] }) })).workflowId;
      const inv = await invoker(starter, 'create_row_and_start', table, { code: '$.payload.code', amount: '$.payload.amount' }, 'row_created');
      const key = `xr-${randomUUID()}`;
      const evBefore = (await eventsOf('start_refused')).length;
      await queueInvoke(inv, key, { code: 'X', amount: 5000 });
      await drainQueue('wb_jobs');
      await drainQueue('wb_jobs');
      const job = await jobOf(key);
      expect(job.status).toBe('done');
      expect(job.result).toMatchObject({ refused: true, mode: 'create_row_and_start' });
      expect(await count(table)).toBe(0);
      expect(await runsOf(starter)).toBe(0);
      expect(await runsOf(guard)).toBe(0);
      const events = await eventsOf('start_refused');
      expect(events).toHaveLength(evBefore + 1);
      const ev = events[events.length - 1];
      expect(ev).toMatchObject({ source: 'row', table_id: table, row_id: null });
      expect(ev.payload.failures.map((f) => f.key)).toEqual(['amount_ok']);

      // a redelivery of the same job finds jobs.result.refused and replays it: no new event, still no row
      const again = await t.app.get(StartRunService).startOrRefuse(sysCtx(), {
        workflowId: starter,
        input: {},
        createRow: { code: 'X', amount: 5000 },
        createRowAs: 'workflow',
        startedBy: null,
        depth: 1,
        job: { id: await jobById(key), idempotencyKey: key },
        onChecksFailed: 'event',
      });
      expect(again.refused?.eventId).toBe(String(job.result.eventId));
      expect((await eventsOf('start_refused')).length).toBe(events.length);
      expect(await count(table)).toBe(0);
      // and a row the guard accepts starts both
      const ok = `xr-${randomUUID()}`;
      await queueInvoke(inv, ok, { code: 'Y', amount: 5 });
      await drainQueue('wb_jobs');
      await drainQueue('wb_jobs');
      expect((await jobOf(ok)).result.runId).toBeDefined();
      expect(await runsOf(guard)).toBe(1);
    }, 30000);

    test('a savepoint rollback takes the on_create run of the same row with it: its automatic transitions are never driven', async () => {
      const table = (await makeTable(ws, 'alice', name('sp'), [colReq('text', { key: 'code' }), colReq('number', { key: 'amount' })])).id;
      const refusing = (await makeWorkflow(ws, 'alice', { key: name('sp_a'), states: STATES, transitions: FINISH, binding: bind(table, 'stage_a', { startChecks: [AMOUNT_OK] }) })).workflowId;
      const auto = (
        await makeWorkflow(ws, 'alice', {
          key: name('sp_c'),
          states: STATES,
          transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done', isAutomatic: true }],
          binding: bind(table, 'stage_c', { startPolicy: 'on_create' }),
        })
      ).workflowId;
      const inv = await invoker(refusing, 'create_row_and_start', table, { code: '$.payload.code', amount: '$.payload.amount' }, 'row_created');
      const spy = jest.spyOn(StartRunService.prototype, 'runAutomaticTransitions');
      try {
        const bad = `sp-${randomUUID()}`;
        await queueInvoke(inv, bad, { code: 'B', amount: 5000 });
        await drainQueue('wb_jobs');
        await drainQueue('wb_jobs');
        expect((await jobOf(bad)).result).toMatchObject({ refused: true });
        expect(await runsOf(auto)).toBe(0);
        expect(spy).not.toHaveBeenCalled();
        // control: the accepted row starts both runs and each is driven once (the on_create run finishes through its automatic transition)
        const good = `sp-${randomUUID()}`;
        await queueInvoke(inv, good, { code: 'G', amount: 5 });
        await drainQueue('wb_jobs');
        await drainQueue('wb_jobs');
        expect((await jobOf(good)).result.runId).toBeDefined();
        expect(spy).toHaveBeenCalledTimes(2);
        expect((await adminSql<{ status: string }>(`select status from workflow_runs where workflow_id = $1`, [auto]))[0].status).toBe('completed');
      } finally {
        spy.mockRestore();
      }
    }, 30000);
  });

  describe('manual and bound starts', () => {
    test('POST /v1/tables/:id/rows/:rowId/runs/:col and POST /v1/workflows/:id/runs refuse with checks_failed', async () => {
      const table = (await makeTable(ws, 'alice', 'manuals', [colReq('number', { key: 'amount' })])).id;
      const { workflowId } = await makeWorkflow(ws, 'alice', {
        key: 'man_wf',
        states: STATES,
        transitions: FINISH,
        binding: { tableId: table, statusColumn: { key: 'stage', label: 'Stage' }, startChecks: [check('small', { '<': [{ var: 'row.amount' }, 10] })] },
      });
      const col = await statusColOf(table);
      const big = (await postRow(table, { amount: 50 })).body.id as string;
      const small = (await postRow(table, { amount: 5 })).body.id as string;
      const refused = await as('alice').post(`/v1/tables/${table}/rows/${big}/runs/${col}`).send({ input: {} });
      expect(refused.status).toBe(422);
      expect(refused.body.code).toBe('checks_failed');
      expect(refused.body.details.failures[0].key).toBe('small');
      expect(await runsOf(workflowId)).toBe(0);
      expect(await valueOf(table, big, 'stage')).toBeNull();
      const viaWorkflow = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, rowRef: { tableId: table, rowId: big } });
      expect(viaWorkflow.status).toBe(422);
      expect(viaWorkflow.body.code).toBe('checks_failed');
      expect((await as('alice').post(`/v1/tables/${table}/rows/${small}/runs/${col}`).send({ input: {} })).status).toBe(201);
      // createRow: the check sees the values just created; a refused one leaves no row
      const rows = await count(table);
      const cr = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, createRow: { amount: 99 } });
      expect(cr.status).toBe(422);
      expect(await count(table)).toBe(rows);
    });

    test('on_condition seam: a refused start is a start_refused event and no run', async () => {
      const table = (await makeTable(ws, 'alice', 'conds', [colReq('number', { key: 'amount' })])).id;
      const { workflowId } = await makeWorkflow(ws, 'alice', {
        key: 'cond_wf',
        states: STATES,
        transitions: FINISH,
        binding: { tableId: table, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_condition', startChecks: [check('small', { '<': [{ var: 'row.amount' }, 10] })] },
      });
      const big = (await postRow(table, { amount: 50 })).body.id as string;
      const small = (await postRow(table, { amount: 1 })).body.id as string;
      const ctx = { workspaceId: ws, requestId: `t12b-${randomUUID()}`, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } };
      const svc = t.app.get(StartRunService);
      const refused = await svc.startOrRefuse(ctx, { workflowId, input: {}, rowRef: { tableId: table, rowId: big }, startedBy: null, automatic: true, onChecksFailed: 'event' });
      expect(refused.refused?.failures.map((f) => f.key)).toEqual(['small']);
      expect(await runsOf(workflowId)).toBe(0);
      const ev = (await eventsOf('start_refused')).filter((e) => e.payload.workflowId === workflowId);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ source: 'row', table_id: table, row_id: big });
      const ok = await svc.startOrRefuse(ctx, { workflowId, input: {}, rowRef: { tableId: table, rowId: small }, startedBy: null, automatic: true, onChecksFailed: 'event' });
      expect(ok.run?.status).toBe('running');
    });
  });

  describe('standalone workflows and PATCH /v1/workflow-versions/:id', () => {
    test('version start checks refuse a manual start; a job start is a start_refused event (source webhook) and the job completes', async () => {
      const { workflowId } = await makeWorkflow(ws, 'alice', {
        key: name('solo'),
        states: STATES,
        transitions: FINISH,
        version: { startChecks: [check('positive', { '>': [{ var: 'input.n' }, 0] })] },
      });
      const no = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: { n: 0 } });
      expect(no.status).toBe(422);
      expect(no.body.code).toBe('checks_failed');
      expect(no.body.details.failures[0].key).toBe('positive');
      expect(await runsOf(workflowId)).toBe(0);
      expect((await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: { n: 1 } })).status).toBe(201);
      const inv = await invoker(workflowId, 'start', null, null, 'schedule');
      const key = `solo-${randomUUID()}`;
      await queueInvoke(inv, key, { n: 0 });
      await drainQueue('wb_jobs');
      const job = await jobOf(key);
      expect(job.status).toBe('done');
      expect(job.result).toMatchObject({ refused: true });
      expect(await runsOf(workflowId)).toBe(1);
      const ev = (await eventsOf('start_refused')).filter((e) => e.payload.workflowId === workflowId);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ source: 'timer', table_id: null, row_id: null }); // the invoker is a schedule (S7)
    });

    test('PATCH: draft ok, published 409 workflow_locked, start_check_calls and start_checks_bound refused', async () => {
      const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: name('patch'), name: 'P' })).body as { id: string; versions: { id: string }[] };
      const v = wf.versions[0].id;
      const ok = await as('alice').patch(`/v1/workflow-versions/${v}`).send({ startChecks: [check('c1', { '>': [{ var: 'input.n' }, 0] })] });
      expect(ok.status).toBe(200);
      expect(ok.body.startChecks).toHaveLength(1);
      expect((await as('alice').get(`/v1/workflow-versions/${v}`)).body.version.startChecks).toHaveLength(1);
      const calls = await as('alice').patch(`/v1/workflow-versions/${v}`).send({ startChecks: [check('c2', { '==': [{ var: 'calls.x' }, 1] })] });
      expect(calls.status).toBe(422);
      expect(calls.body.code).toBe('invalid_definition');
      expect(codesOf(calls)).toContain('start_check_calls');
      // bob is a plain member: no design right
      expect((await as('bob').patch(`/v1/workflow-versions/${v}`).send({ startChecks: [] })).status).toBe(403);
      expect((await as('alice').patch(`/v1/workflow-versions/${v}`).send({ bogus: 1 })).status).toBe(422); // strict body
      expect((await as('alice').post(`/v1/workflow-versions/${v}/publish`)).status).toBe(200);
      const locked = await as('alice').patch(`/v1/workflow-versions/${v}`).send({ startChecks: [] });
      expect(locked.status).toBe(409);
      expect(locked.body.code).toBe('workflow_locked');
      // a bound workflow's start checks belong on the binding
      const table = (await makeTable(ws, 'alice', name('bnd'), [colReq('number', { key: 'amount' })])).id;
      const bound = (await as('alice').post(`/v1/tables/${table}/workflows`).send({ workflowKey: name('bnd_wf'), workflowName: 'B', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' })).body as { workflowId: string };
      const draft = ((await as('alice').get(`/v1/workflows/${bound.workflowId}`)).body as { draftVersionId: string }).draftVersionId;
      const bad = await as('alice').patch(`/v1/workflow-versions/${draft}`).send({ startChecks: [check('c', { '>': [{ var: 'row.amount' }, 0] })] });
      expect(bad.status).toBe(422);
      expect(codesOf(bad)).toContain('start_checks_bound');
      // the same code surfaces in /validate when such a version exists (a draft copied before the binding, here forced)
      await adminSql(`update public.workflow_versions set start_checks = $2::jsonb where id = $1`, [draft, JSON.stringify([check('c', { '>': [{ var: 'row.amount' }, 0] })])]);
      const report = await as('alice').post(`/v1/workflow-versions/${draft}/validate`);
      expect(report.body.problems.map((p: { code: string }) => p.code)).toContain('start_checks_bound');
    });
  });

  describe('start effects', () => {
    let tickets: string;
    let audits: string;
    let ticketWf: string;
    beforeAll(async () => {
      tickets = (await makeTable(ws, 'alice', 'tickets', [colReq('text', { key: 'code' })])).id;
      audits = (await makeTable(ws, 'alice', 'audits', [colReq('text', { key: 'note', unique: true })])).id;
      const log: CommitEffect = { key: 'log', kind: 'create_row', table: audits, values: { note: '{{row.code}}' } };
      ticketWf = (
        await makeWorkflow(ws, 'alice', {
          key: 'tick_wf',
          states: STATES,
          transitions: FINISH,
          binding: { tableId: tickets, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', startEffects: [log] },
        })
      ).workflowId;
    });

    test('an on_create start runs its start effects in the same transaction, recorded as steps on the start entry', async () => {
      const r = await postRow(tickets, { code: name('T') });
      expect(r.status).toBe(201);
      const code = (r.body as { values: { code: string } }).values.code;
      const [col] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'note'`, [audits]);
      expect((await adminSql(`select 1 from ${await phys(audits)} where "${col.physical_name}" = $1`, [code])).length).toBe(1);
      const [run] = await adminSql<{ id: string }>(`select r.id from workflow_runs r where r.workflow_id = $1 and r.row_id = $2`, [ticketWf, (r.body as { id: string }).id]);
      const steps = await stepsOfStart(run.id);
      expect(steps.map((s) => `${s.stage}:${s.key ?? ''}:${s.status}`)).toContain('commit:effect:log:passed');
    });

    test('a start effect that fails refuses the on_create row create (nothing written)', async () => {
      const ticketsBefore = await count(tickets);
      const auditsBefore = await count(audits);
      const runsBefore = await runsOf(ticketWf);
      await wbSnapshot();
      const wbBefore = await wbSnapshot();
      // the audit note is unique: a ticket whose code is already an audit note makes the start effect collide
      const dup = name('DUP');
      const [note] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'note'`, [audits]);
      await adminSql(`insert into ${await phys(audits)} ("${note.physical_name}") values ($1)`, [dup]);
      const r = await postRow(tickets, { code: dup });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('duplicate_key');
      expect(r.body.details.effect).toBe('log');
      expect(await count(tickets)).toBe(ticketsBefore);
      expect(await count(audits)).toBe(auditsBefore + 1); // only the pre-inserted one
      expect(await runsOf(ticketWf)).toBe(runsBefore);
      expect(await wbSnapshot()).toBe(wbBefore);
    });

    test('a standalone workflow runs its version start effects over {input, run, actor}', async () => {
      const note = name('SOLO');
      const { workflowId } = await makeWorkflow(ws, 'alice', {
        key: name('solo_fx'),
        states: STATES,
        transitions: FINISH,
        version: { startEffects: [{ key: 'log', kind: 'create_row', table: audits, values: { note: '{{input.note}}' } }] },
      });
      const r = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: { note } });
      expect(r.status).toBe(201);
      const [col] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'note'`, [audits]);
      expect((await adminSql(`select 1 from ${await phys(audits)} where "${col.physical_name}" = $1`, [note])).length).toBe(1);
      expect((await stepsOfStart((r.body as RunDTO).id)).map((s) => `${s.key ?? ''}:${s.status}`)).toContain('effect:log:passed');
    });

    test('an invalid start effect is refused at PATCH (effect_target)', async () => {
      const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: name('fx_bad'), name: 'X' })).body as { versions: { id: string }[] };
      const bad = await as('alice').patch(`/v1/workflow-versions/${wf.versions[0].id}`).send({ startEffects: [{ key: 'e', kind: 'create_row', table: randomUUID(), values: {} }] });
      expect(bad.status).toBe(422);
      expect(codesOf(bad)).toContain('effect_target');
    });

    test('PATCH /table-workflows re-validates the start definition only when startChecks or startEffects are sent (S8)', async () => {
      const table = (await makeTable(ws, 'alice', name('s8'), [colReq('text', { key: 'code' })])).id;
      const made = (await as('alice').post(`/v1/tables/${table}/workflows`).send({ workflowKey: name('s8_wf'), workflowName: 'S8', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' })).body as { id: string };
      // a defect already in the stored start effects (an effect naming a table that is gone)
      await adminSql(`update public.table_workflows set start_effects = $2::jsonb where id = $1`, [made.id, JSON.stringify([{ key: 'e', kind: 'create_row', table: randomUUID(), values: {} }])]);
      expect((await as('alice').patch(`/v1/table-workflows/${made.id}`).send({ startCondition: { '==': [1, 1] } })).status).toBe(200);
      expect((await as('alice').patch(`/v1/table-workflows/${made.id}`).send({ restartPolicy: 'when_final' })).status).toBe(200);
      const resent = await as('alice').patch(`/v1/table-workflows/${made.id}`).send({ startChecks: [] });
      expect(resent.status).toBe(422);
      expect(codesOf(resent)).toContain('effect_target');
    });

    test('a version with start effects on a bound workflow is start_effects_bound; an on_create binding with a start form or required input is on_create_input (S4)', async () => {
      const table = (await makeTable(ws, 'alice', name('s4'), [colReq('text', { key: 'code' })])).id;
      const made = (await as('alice').post(`/v1/tables/${table}/workflows`).send({ workflowKey: name('s4_wf'), workflowName: 'S4', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create', restartPolicy: 'never' })).body as { workflowId: string };
      const draft = ((await as('alice').get(`/v1/workflows/${made.workflowId}`)).body as { draftVersionId: string }).draftVersionId;
      const codes = async (): Promise<string[]> => ((await as('alice').post(`/v1/workflow-versions/${draft}/validate`)).body.problems as { code: string }[]).map((p) => p.code);
      await adminSql(`update public.workflow_versions set start_effects = $2::jsonb where id = $1`, [draft, JSON.stringify([{ key: 'e', kind: 'create_row', table, values: {} }])]);
      const a = await codes();
      expect(a).toContain('start_effects_bound');
      expect(a).not.toContain('start_checks_bound');
      await adminSql(`update public.workflow_versions set start_effects = '[]'::jsonb, input_schema = $2::jsonb where id = $1`, [draft, JSON.stringify({ type: 'object', 'x-wb-type': 'object', properties: { n: { type: 'number', 'x-wb-type': 'number' } }, required: ['n'] })]);
      expect(await codes()).toContain('on_create_input');
      const pub = await as('alice').post(`/v1/workflow-versions/${draft}/publish`);
      expect(pub.status).toBe(422);
      expect(codesOf(pub)).toContain('on_create_input');
      await adminSql(`update public.workflow_versions set input_schema = '{}'::jsonb where id = $1`, [draft]);
      expect(await codes()).not.toContain('on_create_input');
    });
  });
});
