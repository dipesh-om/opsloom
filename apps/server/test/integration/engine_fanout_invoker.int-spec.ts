// CE-L3: scheduled fan-out invoker. One run per matching row, keyed by a template; a repeat period starts nothing new;
// chunked with progress in the jobs view; a data-ready gate; 20k fixture rows through the chunk runner.
import type { InvokerDTO, TypeSchema } from '@wb/types';
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeRowsBulk, setColumnLevel, setGrant, makeTable, makeWorkflow, makeWorkspace, toTableMeta } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { FanOutRunner, type FanOutState } from '../../src/modules/engine/automation/fan-out.runner';

const text = (): TypeSchema => ({ type: 'string', 'x-wb-type': 'text' });

describe('[engine] fan-out invoker (CE-L3)', () => {
  let t: TestApp;
  let ws: string;
  let wf: string;
  let rowsTable: string;
  let gateTable: string;

  const invoker = async (fanOut: Record<string, unknown>, inputMapping: Record<string, unknown> = { order_id: '$.payload.rowId' }) => {
    const r = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({
      kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut }, inputMapping,
    });
    expect(r.status).toBe(201);
    return (r.body as InvokerDTO).id;
  };
  const tick = (id: string, minute: number) => adminSql(`select private.enqueue_invoker_tick($1::uuid, $2::bigint)`, [id, minute]);
  const runs = async () => Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workflow_id = $1`, [wf]))[0].n);
  const insertRows = async (table: string, n: number) => makeRowsBulk(await toTableMeta((await as('alice').get(`/v1/tables/${table}`)).body), n);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await grantPermissionRole(ws, 'carol', 'designer', ['design_workflows']);
    ({ workflowId: wf } = await makeWorkflow(ws, 'alice', {
      key: 'settle',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    }));
    await adminSql(`update public.workflow_versions set input_schema = $2::jsonb where workflow_id = $1 and status = 'published'`,
      [wf, JSON.stringify({ type: 'object', 'x-wb-type': 'object', properties: { order_id: text() }, required: ['order_id'] })]);
    rowsTable = (await makeTable(ws, 'alice', 'accounts', [colReq('text', { key: 'code' })])).id;
    gateTable = (await makeTable(ws, 'alice', 'batches', [colReq('text', { key: 'code' })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('config: a key template without a row, or a table of another workspace, is refused', async () => {
    const bad = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: rowsTable, keyTemplate: 'x:{{week}}' } } });
    expect(bad.status).toBe(422);
    const other = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: '0190a5f2-0000-7000-8000-000000000001', keyTemplate: '{{rowId}}' } } });
    expect(other.status).toBe(422);
    // a column value is not unique per row: {{rowId}} is required
    const colKey = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: rowsTable, keyTemplate: 'x:{{row.code}}:{{week}}' } } });
    expect(colKey.status).toBe(422);
    // the whole row may not be copied into the payload; an unknown column / filter column is refused at save time
    const whole = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: rowsTable, keyTemplate: '{{rowId}}' } }, inputMapping: { order_id: '$.payload.row' } });
    expect(whole.status).toBe(422);
    const noCol = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: rowsTable, keyTemplate: '{{rowId}}' } }, inputMapping: { order_id: '$.payload.row.nope' } });
    expect(noCol.status).toBe(422);
    const badFilter = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: rowsTable, keyTemplate: '{{rowId}}', filters: [{ column: 'nope', op: 'eq', value: 1 }] } } });
    expect(badFilter.status).toBe(422);
  });

  test('one run per row in chunks; the same period again starts nothing; a new week starts them again', async () => {
    await insertRows(rowsTable, 5);
    const id = await invoker({ tableId: rowsTable, keyTemplate: 'settle:{{rowId}}:{{week}}', chunkSize: 2 });
    const mon = Math.floor(Date.parse('2026-10-12T00:30:00Z') / 60_000);
    await tick(id, mon);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(5);

    // chunk jobs carry progress: 3 chunks (2+2+1), 5 queued, last one done
    const chunks = await adminSql<{ result: { chunk: number; queued: number; done: boolean } }>(
      `select result from public.jobs where kind = 'invoke' and idempotency_key like $1 and result ? 'fanOut' order by (result->>'chunk')::int`, [`sched:${id}:${mon}%`]);
    expect(chunks.map((c) => c.result.chunk)).toEqual([1, 2, 3]);
    expect(chunks[2].result).toMatchObject({ queued: 5, existing: 0, done: true });

    // two days later, same ISO week: a new tick, no new runs
    await tick(id, mon + 2 * 24 * 60);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(5);
    const again = await adminSql<{ result: { queued: number; existing: number; done: boolean } }>(
      `select result from public.jobs where kind = 'invoke' and idempotency_key like $1 and result ? 'fanOut' and (result->>'done')::boolean`, [`sched:${id}:${mon + 2 * 24 * 60}%`]);
    expect(again[0].result).toMatchObject({ queued: 0, existing: 5 });

    // next week: five new runs (keys differ)
    await tick(id, mon + 7 * 24 * 60);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(10);
  });

  test('a filter limits the rows', async () => {
    const before = await runs();
    await as('alice').post(`/v1/tables/${rowsTable}/rows`).send({ values: { code: 'ZZ-ONLY' } });
    const id = await invoker({ tableId: rowsTable, filters: [{ column: 'code', op: 'eq', value: 'ZZ-ONLY' }], keyTemplate: 'only:{{rowId}}:{{date}}' });
    await tick(id, Math.floor(Date.parse('2026-10-13T00:30:00Z') / 60_000));
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 1);
  });

  test('a designer who cannot see the table, a mapped column, a filter column, or all rows is refused (access checked at save)', async () => {
    const fan = (tableId: string, extra: Record<string, unknown> = {}, mapping: Record<string, unknown> = { order_id: '$.payload.rowId' }) =>
      as('carol').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId, keyTemplate: '{{rowId}}', ...extra } }, inputMapping: mapping });
    const cols = [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })];
    const noView = (await makeTable(ws, 'alice', 'acl_noview', cols, { memberActions: ['comment'] })).id;
    expect((await fan(noView)).status).toBe(404);
    const open = (await makeTable(ws, 'alice', 'acl_open', cols)).id;
    expect((await fan(open, {}, { order_id: '$.payload.row.code' })).status).toBe(201);
    await setColumnLevel(ws, open, 'secret', 'member', 'hidden');
    expect((await fan(open, {}, { order_id: '$.payload.row.secret' })).status).toBe(422);
    expect((await fan(open, { filters: [{ column: 'secret', op: 'eq', value: 'x' }] })).status).toBe(422);
    const scoped = (await makeTable(ws, 'alice', 'acl_scoped', cols)).id;
    await setGrant(ws, scoped, 'member', ['view'], { view: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
    const r = await fan(scoped);
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toMatch(/some rows/);
    // the same scoped table is allowed for the owner (every row)
    expect((await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: scoped, keyTemplate: '{{rowId}}' } }, inputMapping: { order_id: '$.payload.rowId' } })).status).toBe(201);
    // and the gate table follows the same rule
    expect((await fan(open, { ready: { tableId: scoped } })).status).toBe(422);
  });

  test('only the columns the mapping names reach the row job, and the saved config is what runs', async () => {
    const id = await invoker({ tableId: rowsTable, filters: [{ column: 'code', op: 'eq', value: 'ZZ-ONLY' }], keyTemplate: 'cols:{{rowId}}:{{date}}' }, { order_id: '$.payload.row.code' });
    expect((await adminSql<{ c: { fanOut: { columns: string[] } } }>(`select config c from public.invokers where id = $1`, [id]))[0].c.fanOut.columns).toEqual(['code']);
    await tick(id, Math.floor(Date.parse('2026-10-15T00:30:00Z') / 60_000));
    await drainQueue('wb_jobs', { maxRounds: 100 });
    const payloads = await adminSql<{ payload: { payload: { row: Record<string, unknown> } } }>(`select payload from public.jobs where idempotency_key like $1`, [`fanout:${id}:%`]);
    expect(payloads).toHaveLength(1);
    expect(Object.keys(payloads[0].payload.payload.row)).toEqual(['code']);
    expect((await adminSql(`select 1 from public.workflow_runs where workflow_id = $1 and context ->> 'order_id' = 'ZZ-ONLY'`, [wf])).length).toBeGreaterThanOrEqual(1);
  });

  test('data-ready gate: waits on its own deadline without using the tick job attempts, then resumes; expires loudly', async () => {
    const before = await runs();
    const id = await invoker({ tableId: rowsTable, filters: [{ column: 'code', op: 'eq', value: 'ZZ-ONLY' }], keyTemplate: 'gated:{{rowId}}:{{week}}', ready: { tableId: gateTable, filters: [{ column: 'code', op: 'eq', value: 'batch-1' }], waitHours: 1 } });
    const minute = Math.floor(Date.parse('2026-10-14T00:30:00Z') / 60_000);
    await tick(id, minute);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    const tickJob = (await adminSql<{ status: string; attempts: number; result: { waiting: boolean } }>(`select status, attempts, result from public.jobs where idempotency_key = $1`, [`sched:${id}:${minute}`]))[0];
    expect(tickJob).toMatchObject({ status: 'done', result: { waiting: true } });
    expect(tickJob.attempts).toBeLessThanOrEqual(1);
    expect(await runs()).toBe(before);
    // still not ready on later polls: more wait jobs, the tick job is untouched
    await drainQueue('wb_jobs', { maxRounds: 100, ignoreDelay: true });
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from public.jobs where idempotency_key like $1`, [`sched:${id}:${minute}:wait:%`]))[0].n)).toBeGreaterThanOrEqual(1);
    // data arrives: the next poll starts the fan-out
    await as('alice').post(`/v1/tables/${gateTable}/rows`).send({ values: { code: 'batch-1' } });
    await drainQueue('wb_jobs', { maxRounds: 100, ignoreDelay: true });
    expect(await runs()).toBe(before + 1);

    // a gate that never opens expires: the wait job dies permanently with the reason
    const id2 = await invoker({ tableId: rowsTable, keyTemplate: 'never:{{rowId}}:{{week}}', ready: { tableId: gateTable, filters: [{ column: 'code', op: 'eq', value: 'never' }], waitHours: 1 } });
    const m2 = Math.floor(Date.parse('2026-10-14T01:30:00Z') / 60_000);
    await tick(id2, m2);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    await adminSql(`update public.jobs set payload = jsonb_set(payload, '{fanOut,gateSince}', to_jsonb(to_char(now() - interval '2 hours', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) where idempotency_key like $1 and status = 'pending'`, [`sched:${id2}:${m2}:wait:%`]);
    await drainQueue('wb_jobs', { maxRounds: 100, ignoreDelay: true });
    const dead = await adminSql<{ status: string; last_error: string }>(`select status, last_error from public.jobs where idempotency_key like $1 order by created_at desc limit 1`, [`sched:${id2}:${m2}:wait:%`]);
    expect(dead[0].status).toBe('dead');
    expect(dead[0].last_error).toMatch(/not ready within 1 h/);
  });

  test('20k fixture rows through the chunk runner (the drain helper cannot run 20k jobs under the per-workspace limit): every chunk completes, one ledger job per row, a re-run queues nothing', async () => {
    const big = (await makeTable(ws, 'alice', 'big', [colReq('text', { key: 'code' })])).id;
    await insertRows(big, 20_000);
    const runner = t.app.get(FanOutRunner);
    const ctx = { workspaceId: ws, requestId: 'fanout-20k', actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } };
    const inv = await invoker({ tableId: big, keyTemplate: 'big:{{rowId}}:{{week}}', chunkSize: 500 });
    const drive = async (rootKey: string) => {
      let state: FanOutState | null = null;
      let last: Record<string, unknown> = {};
      for (let i = 0; i < 100; i++) {
        last = await runner.run(ctx, { job: { id: 'x', idempotencyKey: state ? `${rootKey}:chunk:${state.chunks + 1}` : rootKey, depth: 1 }, invokerId: inv, basePayload: {}, config: state ? state.config : { tableId: big, keyTemplate: 'big:{{rowId}}:{{week}}', chunkSize: 500, chunkDelaySeconds: 0 }, scheduledFor: '2026-10-12T00:30:00Z', state, rootRunId: null });
        if (last.done) break;
        const next: { payload: { fanOut: FanOutState } }[] = await adminSql<{ payload: { fanOut: FanOutState } }>(`select payload from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, `${rootKey}:chunk:${(state?.chunks ?? 0) + 2}`]);
        state = next[0].payload.fanOut;
      }
      return last;
    };
    const started = Date.now();
    const first = await drive('sched:big:1');
    expect(Date.now() - started).toBeLessThan(120_000);
    expect(first).toMatchObject({ done: true, queued: 20_000, existing: 0 });
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from public.jobs where workspace_id = $1 and idempotency_key like $2`, [ws, `fanout:${inv}:big:%`]))[0].n)).toBe(20_000);
    const second = await drive('sched:big:2');
    expect(second).toMatchObject({ done: true, queued: 0, existing: 20_000 });
  }, 300_000);
});
