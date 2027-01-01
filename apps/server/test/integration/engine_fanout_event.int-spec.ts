// MIG1-T7: event-triggered fan-out. An event of an `event` invoker starts one run per matching row; the event id is in every row key,
// so the same event never starts a row twice and a new event does; `fromEvent.filterRowsBy` limits the rows by the event's payload.
import type { InvokerDTO, TypeSchema } from '@wb/types';
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeRowsBulk, makeTable, makeWorkflow, makeWorkspace, toTableMeta } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { DbService } from '../../src/db/db.service';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';

const text = (): TypeSchema => ({ type: 'string', 'x-wb-type': 'text' });

describe('[engine] event-triggered fan-out (MIG1-T7)', () => {
  let t: TestApp;
  let ws: string;
  let wf: string;
  let rows: string;
  let seq = 0;

  const fanOut = (extra: Record<string, unknown> = {}) => ({ tableId: rows, keyTemplate: 'notify:{{rowId}}:{{eventId}}', ...extra });
  const invoker = async (config: Record<string, unknown>, kind = 'event') => {
    const r = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({
      kind, mode: 'start', config: { eventType: 'hub_closed', fanOut: fanOut(config) }, inputMapping: { order_id: '$.payload.rowId' },
    });
    expect([r.status, r.body.message]).toEqual([201, undefined]);
    return (r.body as InvokerDTO).id;
  };
  /** What the outbox does for an event: one `invoke` job per subscribed invoker, keyed `<event>:<invoker>`. */
  const emit = async (invokerId: string, eventId: string, payload: Record<string, unknown>, depth = 1) =>
    t.app.get(DbService).withWorker(ws, 'fanout-event-test', (tx) =>
      t.app.get(EngineJobsService).queue(tx, { workspaceId: ws, kind: 'invoke', idempotencyKey: `${eventId}:${invokerId}`, eventId: undefined, payload: { invokerId, payload, eventId }, rootRunId: null, depth }),
    );
  const runs = async () => Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workflow_id = $1`, [wf]))[0].n);
  const newEvent = () => `0190a5f2-0000-7000-8000-${String(++seq).padStart(12, '0')}`;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    ({ workflowId: wf } = await makeWorkflow(ws, 'alice', {
      key: 'notify',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    }));
    await adminSql(`update public.workflow_versions set input_schema = $2::jsonb where workflow_id = $1 and status = 'published'`,
      [wf, JSON.stringify({ type: 'object', 'x-wb-type': 'object', properties: { order_id: text() }, required: ['order_id'] })]);
    rows = (await makeTable(ws, 'alice', 'accounts', [colReq('text', { key: 'code' }), colReq('text', { key: 'hub' })])).id;
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'hub_closed', name: 'Hub closed', payloadSchema: { type: 'object', 'x-wb-type': 'object', properties: { hubId: text() } } })).status).toBe(201);
    await makeRowsBulk(await toTableMeta((await as('alice').get(`/v1/tables/${rows}`)).body), 5);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('config: {{eventId}} is required for events and refused for schedules; a bad filterRowsBy is refused at save time', async () => {
    const post = (config: Record<string, unknown>, kind = 'event') =>
      as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind, mode: 'start', config: kind === 'schedule' ? { cron: '0 6 * * 1', ...config } : { eventType: 'hub_closed', ...config } });
    expect((await post({ fanOut: fanOut({ keyTemplate: 'x:{{rowId}}' }) })).status).toBe(422);
    expect((await post({ fanOut: fanOut({ keyTemplate: 'x:{{rowId}}:{{eventId}}:{{week}}' }) })).status).toBe(422);
    expect((await post({ fanOut: fanOut({ keyTemplate: 'x:{{rowId}}:{{eventId}}' }) }, 'schedule')).status).toBe(422);
    expect((await post({ fanOut: fanOut({ fromEvent: { filterRowsBy: { hub: 'hubId' } } }) }, 'schedule')).status).toBe(422);
    expect((await post({ fanOut: fanOut({ fromEvent: { filterRowsBy: { nope: 'hubId' } } }) })).status).toBe(422);
    expect((await post({ fanOut: fanOut({ fromEvent: { filterRowsBy: { hub: 'not a path!' } } }) })).status).toBe(422);
    expect((await post({ fanOut: fanOut({ fromEvent: { filterRowsBy: { hub: 'hubId' } } }) })).status).toBe(201);
    // a typo'd event type is refused for a fan-out invoker too (it would save and never fire)
    expect((await post({ eventType: 'hub_clsoed', fanOut: fanOut() })).status).toBe(422);
  });

  test('event_starts_one_run_per_matching_row', async () => {
    const before = await runs();
    const id = await invoker({ chunkSize: 2 });
    await emit(id, newEvent(), { hubId: 'h1' });
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 5);
  });

  test('same_event_twice_starts_nothing_new', async () => {
    const id = await invoker({});
    const ev = newEvent();
    const before = await runs();
    await emit(id, ev, { hubId: 'h1' });
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 5);
    // the event is redelivered under another job key: every row key holds the event id, so nothing is queued
    await t.app.get(DbService).withWorker(ws, 'redeliver', (tx) =>
      t.app.get(EngineJobsService).queue(tx, { workspaceId: ws, kind: 'invoke', idempotencyKey: `redelivery:${ev}:${id}`, payload: { invokerId: id, payload: { hubId: 'h1' }, eventId: ev }, rootRunId: null, depth: 1 }));
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 5);
    const done = await adminSql<{ result: { queued: number; existing: number } }>(`select result from public.jobs where idempotency_key = $1`, [`redelivery:${ev}:${id}`]);
    expect(done[0].result).toMatchObject({ queued: 0, existing: 5 });
    // a new event is a new fact: the rows start again
    await emit(id, newEvent(), { hubId: 'h1' });
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 10);
  });

  test('filter_from_event_payload: only the event hub\'s rows fan out; an event without the field starts nothing', async () => {
    const hubTable = (await makeTable(ws, 'alice', 'hubbed', [colReq('text', { key: 'code' }), colReq('text', { key: 'hub' })])).id;
    for (const [code, hub] of [['a', 'north'], ['b', 'north'], ['c', 'south']]) await as('alice').post(`/v1/tables/${hubTable}/rows`).send({ values: { code, hub } });
    const id = await invoker({ tableId: hubTable, fromEvent: { filterRowsBy: { hub: 'hubId' } } });
    const before = await runs();
    await emit(id, newEvent(), { hubId: 'north' });
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 2);
    // a hub with no rows starts nothing (fail closed)
    await emit(id, newEvent(), { hubId: 'east' });
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 2);
    // no hubId in the payload must not mean "every row"
    const bad = newEvent();
    await emit(id, bad, {});
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 2);
    const job = (await adminSql<{ status: string; last_error: string }>(`select status, last_error from public.jobs where idempotency_key = $1`, [`${bad}:${id}`]))[0];
    expect(job.status).toBe('dead');
    expect(job.last_error).toMatch(/no value at "hubId"/);
  });

  test('partial_failure_is_reported_and_retried: a failed chunk retries, and no row starts twice', async () => {
    const id = await invoker({ chunkSize: 2 });
    // on the prototype: the runner that handles the job may hold another EngineJobsService instance than the test's
    const proto = EngineJobsService.prototype;
    const original = proto.queueMany;
    let calls = 0;
    proto.queueMany = async function (this: EngineJobsService, tx, specs) {
      if (specs.some((s) => s.idempotencyKey.startsWith(`fanout:${id}:`)) && ++calls === 2) throw new Error('transient: connection reset');
      return original.call(this, tx, specs);
    };
    const before = await runs();
    const ev = newEvent();
    try {
      await emit(id, ev, { hubId: 'h1' });
      await drainQueue('wb_jobs', { maxRounds: 100 });
      await drainQueue('wb_jobs', { maxRounds: 100, ignoreDelay: true });
    } finally {
      proto.queueMany = original;
    }
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(await runs()).toBe(before + 5);
    const failed = await adminSql<{ attempts: number }>(`select attempts from public.jobs where idempotency_key = $1`, [`${ev}:${id}:chunk:2`]);
    expect(failed[0].attempts).toBe(1);
    // the state at the end counts every row once
    const last = await adminSql<{ result: { queued: number; existing: number; done: boolean } }>(`select result from public.jobs where idempotency_key like $1 and (result->>'done')::boolean`, [`${ev}:${id}:chunk:%`]);
    expect(last[0].result).toMatchObject({ queued: 5, existing: 0 });
  });

  test('schedule_fanout_unchanged: engine_fanout_invoker keeps passing (a schedule still keys on its period)', async () => {
    const r = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId: rows, keyTemplate: 'settle:{{rowId}}:{{week}}' } }, inputMapping: { order_id: '$.payload.rowId' } });
    expect(r.status).toBe(201);
  });

  const sourceTable = async (name: string) => (await makeTable(ws, 'alice', name, [colReq('text', { key: 'name' })])).id;
  const rowInvoker = async (kind: 'row_updated' | 'inflow_event' | 'row_created', tableId: string, config: Record<string, unknown> = {}) => {
    const r = await as('alice').post(`/v1/workflows/${wf}/invokers`).send({
      kind, mode: 'start', tableId, config: { fanOut: fanOut({ keyTemplate: 'src:{{rowId}}:{{eventId}}' }), ...config }, inputMapping: { order_id: '$.payload.rowId' },
    });
    expect([r.status, r.body.message]).toEqual([201, undefined]);
    return (r.body as InvokerDTO).id;
  };

  test('row_updated: a bulk page of 2 source rows fans out 2 x N runs (one event id per page, so the key also holds the source row)', async () => {
    const src = await sourceTable('src_updated');
    const ids: string[] = [];
    for (const name of ['a', 'b']) ids.push((await as('alice').post(`/v1/tables/${src}/rows`).send({ values: { name } })).body.id);
    await rowInvoker('row_updated', src);
    await drainQueue('wb_events');
    await drainQueue('wb_jobs', { maxRounds: 100 });
    const before = await runs();
    const r = await as('alice').patch(`/v1/tables/${src}/rows`).send({ rowIds: ids, values: { name: 'changed' } });
    expect(r.status).toBe(200);
    await drainQueue('wb_events');
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 10);
    // each source row's event is its own: the children carry that row's id under event.rowId
    const seen = await adminSql<{ n: string }>(`select count(distinct payload #>> '{payload,event,rowId}') n from public.jobs where idempotency_key like 'fanout:%' and payload #>> '{payload,event,tableId}' = $1`, [src]);
    expect(Number(seen[0].n)).toBe(2);
  });

  test('inflow_event: a sync write fans out over the rows', async () => {
    const src = await sourceTable('src_inflow');
    await rowInvoker('inflow_event', src, { ops: ['inserted'] });
    const before = await runs();
    await t.app.get(DbService).withWorker(ws, 'inflow-fanout', async (tx) => {
      const table = await t.app.get(TableCatalog).load(tx, src, { workspaceId: ws });
      await t.app.get(RowWriter).write(tx, table, null, { name: 'S1' }, 'inflow', { kind: 'system', userId: null, roles: [], attributes: {} } as never, { syncRunId: newEvent() });
    });
    await drainQueue('wb_events');
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 5);
  });

  test('loop guard: a fan-out past the depth limit is refused and starts nothing; its children are one level deeper', async () => {
    const id = await invoker({});
    const before = await runs();
    const deep = newEvent();
    await emit(id, deep, { hubId: 'h1' }, 3);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before);
    const job = (await adminSql<{ status: string; last_error: string }>(`select status, last_error from public.jobs where idempotency_key = $1`, [`${deep}:${id}`]))[0];
    expect(job).toMatchObject({ status: 'dead' });
    expect(job.last_error).toMatch(/refused at chain depth 3/);
    const ok = newEvent();
    await emit(id, ok, { hubId: 'h1' }, 2);
    await drainQueue('wb_jobs', { maxRounds: 100 });
    expect(await runs()).toBe(before + 5);
    const depths = await adminSql<{ depth: number }>(`select distinct depth from public.jobs where idempotency_key like $1`, [`fanout:${id}:%:${ok}`]);
    expect(depths).toEqual([{ depth: 3 }]);
  });

  test('loop through a real emitter: runs that raise the fan-out event again are cut off after a bounded number of levels', async () => {
    await adminSql(`insert into public.event_types (workspace_id, key, name) values ($1, 'loop_evt', 'Loop') on conflict do nothing`, [ws]);
    const loopWf = await makeWorkflow(ws, 'alice', {
      key: 'loopy',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      emitters: [{ emitOn: 'state_enter', stateKey: 'start', target: 'event', config: { eventType: 'loop_evt' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }] as never,
    });
    const loopTable = await sourceTable('loop_rows');
    for (const name of ['x', 'y']) await as('alice').post(`/v1/tables/${loopTable}/rows`).send({ values: { name } });
    const inv = await as('alice').post(`/v1/workflows/${loopWf.workflowId}/invokers`).send({
      kind: 'event', mode: 'start', config: { eventType: 'loop_evt', fanOut: { tableId: loopTable, keyTemplate: 'loop:{{rowId}}:{{eventId}}' } }, inputMapping: {},
    });
    expect(inv.status).toBe(201);
    await emit(inv.body.id, newEvent(), {});
    for (let i = 0; i < 12; i++) {
      await drainQueue('wb_events', { maxRounds: 20 });
      await drainQueue('wb_jobs', { maxRounds: 100, ignoreDelay: true });
    }
    const n = Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workflow_id = $1`, [loopWf.workflowId]))[0].n);
    expect(n).toBeGreaterThanOrEqual(2); // the first level ran
    expect(n).toBeLessThanOrEqual(2 + 4 + 8); // and the loop was cut off, not multiplied without bound
    expect((await adminSql(`select 1 from public.jobs where status = 'dead' and last_error like '%Event fan-out is refused%' and workspace_id = $1`, [ws])).length).toBeGreaterThanOrEqual(1);
  });
});
