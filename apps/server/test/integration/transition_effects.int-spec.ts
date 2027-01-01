// Track D Task 12b (part A): in-commit effects (create_row, update_row, fire_transition) and system_only transitions.
// The commit stage plans the effect targets read-only, takes ONE RowWriter.lockRows call, and only then evaluates
// conditions and values; any effect failure aborts the whole transaction. Also: the shared automatic-transition budget
// (effects + automatic transitions cannot loop across runs), lookup/link resolution, definition validation and the runtime
// guards of effect chains (limit, depth, system_only of the PINNED version).
import type { CommitEffect, NamedCheck, RunDetailDTO, RunDTO, TransitionResult } from '@wb/types';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const check = (key: string, rule: object): NamedCheck => ({ key, label: key, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity: 'block' });
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[engine] in-commit effects and system_only transitions', () => {
  const hooks: PipelineHooks = {};
  let t: TestApp;
  let ws: string;
  let orders: string;
  let vehicles: string;
  let reservations: string;
  let notes: string;
  let ordersStatusCol: string;
  let counters: string;
  let berths: string;
  let berthStatusCol: string;
  let docks: string;
  let dockRow: string;
  let dockRun: string;
  let pingpong: string;
  let pingStatusCol: string;
  let pongStatusCol: string;
  let vehiclesStatusCol: string;
  let fanout: string;
  let fanStatusCol: string;
  let n = 0;

  let wbBase: string | null = null; // per test: the workspace's newest wb_events outbox id (uuid v7: time ordered) at the first snapshot

  afterEach(() => {
    wbBase = null;
    hooks.afterPlan = undefined;
    hooks.afterLock = undefined;
  });

  const physical = async (tableId: string): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const pcol = async (tableId: string, key: string): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [tableId, key]);
    return `"${x.physical_name}"`;
  };
  const addRow = async (tableId: string, values: Record<string, unknown>): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };
  const rowValues = async (tableId: string, rowId: string): Promise<Record<string, unknown>> => {
    const r = await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`);
    expect(r.status).toBe(200);
    return (r.body as { row: { values: Record<string, unknown> } }).row.values;
  };
  const startRun = async (tableId: string, statusCol: string, rowId: string): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows/${rowId}/runs/${statusCol}`).send({ input: {} });
    expect(r.status).toBe(201);
    return (r.body as RunDTO).id;
  };
  const fire = (runId: string, key: string, body: Record<string, unknown> = { input: {} }) => as('alice').post(`/v1/runs/${runId}/transitions/${key}`).send(body);
  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const count = async (tableId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from ${await physical(tableId)}`))[0].n);
  const detail = async (runId: string): Promise<RunDetailDTO> => (await as('alice').get(`/v1/runs/${runId}`)).body as RunDetailDTO;
  /**
   * What a rolled-back transition must leave untouched: the own row, the run, its history and jobs, and for every effect table
   * its rows, `row_history`, `events` and the `wb_events` outbox of the workspace.
   */
  const snapshot = async (tableId: string, rowId: string, runId: string, effectTables: string[] = []) => {
    const rows = await adminSql<Record<string, unknown>>(`select * from ${await physical(tableId)} where id = $1`, [rowId]);
    const run = await adminSql<Record<string, unknown>>(`select lock_version, current_state_id, status, context from workflow_runs where id = $1`, [runId]);
    const hist = await adminSql<{ n: string }>(`select count(*) as n from run_history where run_id = $1`, [runId]);
    const outbox = await adminSql<{ n: string }>(`select count(*) as n from jobs where run_id = $1`, [runId]);
    const ids = [tableId, ...effectTables];
    const effect: Record<string, unknown> = {};
    for (const tid of effectTables) effect[tid] = (await adminSql(`select id, version from ${await physical(tid)} order by id`)).map((r) => JSON.stringify(r));
    const rowHistory = await adminSql<{ n: string }>(`select count(*) as n from row_history where workspace_id = $1 and table_id = any($2::uuid[])`, [ws, ids]);
    const events = await adminSql<{ n: string }>(`select count(*) as n from events where workspace_id = $1 and table_id = any($2::uuid[])`, [ws, ids]);
    // messages newer than the first snapshot of this test (never a plain count: the relay may consume/archive older ones meanwhile)
    wbBase ??= (await adminSql<{ m: string }>(`select coalesce(max(id::text), '00000000-0000-0000-0000-000000000000') as m from public.queue_outbox where queue = 'wb_events' and message ->> 'workspaceId' = $1`, [ws]))[0].m;
    const wbEvents = await adminSql<{ n: string }>(`select count(*) as n from public.queue_outbox where queue = 'wb_events' and message ->> 'workspaceId' = $1 and id > $2::uuid`, [ws, wbBase]);
    return { rows, run, history: hist[0].n, jobs: outbox[0].n, effect, rowHistory: rowHistory[0].n, events: events[0].n, wbEvents: wbEvents[0].n };
  };
  const deadlockCount = async (): Promise<number> => {
    await adminSql(`select pg_stat_force_next_flush()`).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1600));
    await adminSql(`select pg_stat_clear_snapshot()`).catch(() => undefined);
    return Number((await adminSql<{ d: string }>(`select deadlocks as d from pg_stat_database where datname = current_database()`))[0].d);
  };
  /**
   * pg_stat_force_next_flush only flushes the ADMIN backend; the app pool's backends flush their counters when they go idle. So
   * when the counter has not moved after the concurrent run, poll up to ~12 s for a late flush (an unmoved counter stays the
   * common case, and costs the wait). The never-500 assertion on the responses is the real guard; this is a best-effort second.
   */
  const deadlocks = async (before?: number): Promise<number> => {
    let now = await deadlockCount();
    for (let i = 0; before !== undefined && now === before && i < 5; i++) {
      await new Promise((r) => setTimeout(r, 2400));
      now = await deadlockCount();
    }
    return now;
  };
  const redraft = async (workflowId: string, transitionKey: string, patch: Record<string, unknown>): Promise<void> => {
    const draft = await as('alice').post(`/v1/workflows/${workflowId}/draft`);
    expect(draft.status).toBe(200);
    const dv = (draft.body as { id: string }).id;
    const dg = (await as('alice').get(`/v1/workflow-versions/${dv}`)).body as { transitions: { id: string; key: string }[] };
    const patched = await as('alice').patch(`/v1/transitions/${dg.transitions.find((x) => x.key === transitionKey)!.id}`).send(patch);
    expect(patched.status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${dv}/publish`)).status).toBeLessThan(300);
  };
  const statusOfRun = async (id: string): Promise<string> => (await adminSql<{ status: string }>(`select status from workflow_runs where id = $1`, [id]))[0].status;
  const problemCodes = (r: { body: { details?: { problems?: { code: string }[] } } }): string[] => (r.body.details?.problems ?? []).map((x) => x.code);
  const code = (base: string): string => `${base}-${++n}`;
  const ident = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    vehicles = (await makeTable(ws, 'alice', 'vehicles', [colReq('text', { key: 'code', unique: true }), colReq('checkbox', { key: 'blocked' })])).id;
    reservations = (await makeTable(ws, 'alice', 'reservations', [colReq('text', { key: 'slot', unique: true }), colReq('text', { key: 'note' })])).id;
    notes = (await makeTable(ws, 'alice', 'notes', [colReq('text', { key: 'label' }), colReq('link', { key: 'reservation', linkTableId: reservations })])).id;
    orders = (
      await makeTable(ws, 'alice', 'orders', [
        colReq('text', { key: 'code', unique: true }),
        colReq('text', { key: 'vehicle' }),
        colReq('text', { key: 'peer' }),
        colReq('number', { key: 'qty' }),
        colReq('link', { key: 'vehicle_link', linkTableId: vehicles }),
      ])
    ).id;
    counters = (await makeTable(ws, 'alice', 'counters', [colReq('number', { key: 'ref', unique: true }), colReq('number', { key: 'hits' })])).id;
    berths = (await makeTable(ws, 'alice', 'berths', [colReq('text', { key: 'code', unique: true })])).id;
    docks = (await makeTable(ws, 'alice', 'docks', [colReq('text', { key: 'code', unique: true })])).id;

    // the fired workflow first (a fire_transition effect needs its target published)
    await makeWorkflow(ws, 'alice', {
      key: 'veh_wf',
      states: [st('available', 'initial'), st('assigned', 'normal'), st('done', 'final')],
      transitions: [
        { key: 'assign_vehicle', name: 'Assign vehicle', fromStateKey: 'available', toStateKey: 'assigned', systemOnly: true, checks: [check('vehicle_free', { '!': [{ var: 'row.blocked' }] })] },
      ],
      binding: { tableId: vehicles, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    vehiclesStatusCol = ((await as('alice').get(`/v1/tables/${vehicles}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;

    // a berth's run takes the system_only `take`, after which its AUTOMATIC `settle` completes it
    await makeWorkflow(ws, 'alice', {
      key: 'berth_wf',
      states: [st('free', 'initial'), st('taken', 'normal'), st('done', 'final')],
      transitions: [
        { key: 'take', name: 'Take', fromStateKey: 'free', toStateKey: 'taken', systemOnly: true },
        { key: 'settle', name: 'Settle', fromStateKey: 'taken', toStateKey: 'done', isAutomatic: true },
      ],
      binding: { tableId: berths, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    berthStatusCol = ((await as('alice').get(`/v1/tables/${berths}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    // fan-out: one transition fires `go` on 10 runs, each of which then has 3 automatic hops (per-run budget of 25, not shared)
    fanout = (await makeTable(ws, 'alice', 'fanout', [colReq('text', { key: 'code', unique: true })])).id;
    await makeWorkflow(ws, 'alice', {
      key: 'fan_wf',
      states: [st('g0', 'initial'), st('g1', 'normal'), st('g2', 'normal'), st('g3', 'normal'), st('g4', 'final')],
      transitions: [
        { key: 'go', name: 'Go', fromStateKey: 'g0', toStateKey: 'g1', systemOnly: true },
        { key: 'a1', name: 'A1', fromStateKey: 'g1', toStateKey: 'g2', isAutomatic: true },
        { key: 'a2', name: 'A2', fromStateKey: 'g2', toStateKey: 'g3', isAutomatic: true },
        { key: 'a3', name: 'A3', fromStateKey: 'g3', toStateKey: 'g4', isAutomatic: true },
      ],
      binding: { tableId: fanout, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    fanStatusCol = ((await as('alice').get(`/v1/tables/${fanout}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    // a dock's `gate` is a plain transition in v1; a run starts on v1, THEN v2 makes `gate` system_only: the run stays pinned to v1
    const dock = await makeWorkflow(ws, 'alice', {
      key: 'dock_wf',
      states: [st('open', 'initial'), st('closed', 'final')],
      transitions: [{ key: 'gate', name: 'Gate', fromStateKey: 'open', toStateKey: 'closed' }],
      binding: { tableId: docks, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const dockStatusCol = ((await as('alice').get(`/v1/tables/${docks}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    dockRow = await addRow(docks, { code: 'DOCK-1' });
    dockRun = await startRun(docks, dockStatusCol, dockRow);
    await redraft(dock.workflowId, 'gate', { systemOnly: true });

    const eff = (e: CommitEffect): CommitEffect => e;
    const opp = (peerKey: string): CommitEffect[] => [
      eff({ key: peerKey, kind: 'update_row', table: orders, target: { lookup: { column: 'code', value: '{{row.peer}}' } }, values: { qty: '{{row.qty}}' } }),
    ];
    await makeWorkflow(ws, 'alice', {
      key: 'ord_wf',
      states: [st('start', 'initial'), st('ready', 'normal'), st('done', 'final')],
      transitions: [
        // a create_row into reservations with the order's code as the (unique) slot
        { key: 'reserve', name: 'Reserve', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [eff({ key: 'mk', kind: 'create_row', table: reservations, values: { slot: '{{row.code}}', note: 'first' } })] },
        // fires the vehicle's system_only transition, looked up through the order's `vehicle` code
        {
          key: 'dispatch',
          name: 'Dispatch',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: [eff({ key: 'assign_vehicle', kind: 'fire_transition', table: vehicles, target: { lookup: { column: 'code', value: '{{row.vehicle}}' } }, transitionKey: 'assign_vehicle' })],
        },
        // four effects: order, a link through effects.<key>, a false condition, a second create linking the first
        {
          key: 'plan_all',
          name: 'Plan all',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: [
            eff({ key: 'first', kind: 'create_row', table: reservations, values: { slot: '{{row.code}}-a', note: 'one' } }),
            eff({ key: 'second', kind: 'create_row', table: reservations, values: { slot: '{{row.code}}-b', note: 'two' }, condition: { '==': [1, 2] } }),
            eff({ key: 'link', kind: 'create_row', table: notes, values: { label: 'for {{row.code}}', reservation: '{{effects.first.id}}' } }),
            eff({ key: 'stamp', kind: 'update_row', table: reservations, target: { effect: 'first' }, values: { note: 'stamped {{effects.first.values.slot}}' } }),
          ],
        },
        // concurrency: each touches the peer order (looked up by code) and stays in `ready`
        { key: 'touch', name: 'Touch', fromStateKey: 'ready', toStateKey: 'ready', commitEffects: opp('touch_peer') },
        // copies row.qty onto the peer only while row.qty > 0 (evaluated after the locks)
        {
          key: 'guarded',
          name: 'Guarded',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: [
            eff({ key: 'push', kind: 'update_row', table: orders, target: { lookup: { column: 'code', value: '{{row.peer}}' } }, values: { qty: '{{row.qty}}' }, condition: { '>': [{ var: 'row.qty' }, 0] } }),
          ],
        },
        { key: 'to_ready', name: 'To ready', fromStateKey: 'start', toStateKey: 'ready' },
        // linkColumn targets: the link is set by the transition's own form input (planned against the row AS WRITTEN) or already there
        {
          key: 'link_dispatch',
          name: 'Link dispatch',
          fromStateKey: 'start',
          toStateKey: 'ready',
          inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { vehicle_link: { type: 'string', 'x-wb-type': 'link', 'x-wb-table': vehicles, format: 'uuid' } }, required: ['vehicle_link'] },
          commitEffects: [eff({ key: 'assign_vehicle', kind: 'fire_transition', table: vehicles, target: { linkColumn: 'vehicle_link' }, transitionKey: 'assign_vehicle' })],
        },
        {
          key: 'preset_dispatch',
          name: 'Preset dispatch',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: [eff({ key: 'assign_vehicle', kind: 'fire_transition', table: vehicles, target: { linkColumn: 'vehicle_link' }, transitionKey: 'assign_vehicle' })],
        },
        // a lookup value the number column cannot hold ('O-12') finds nothing; a numeric one finds the row
        { key: 'bump_bad', name: 'Bump bad', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [eff({ key: 'bump', kind: 'update_row', table: counters, target: { lookup: { column: 'ref', value: '{{row.code}}' } }, values: { hits: 1 } })] },
        { key: 'dup_counter', name: 'Dup counter', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [eff({ key: 'mk', kind: 'create_row', table: counters, values: { ref: '{{row.qty}}', hits: 1 } })] },
        {
          key: 'fan_out',
          name: 'Fan out',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: Array.from({ length: 10 }, (_, i) => eff({ key: `go${i}`, kind: 'fire_transition', table: fanout, target: { lookup: { column: 'code', value: `{{row.vehicle}}-${i}` } }, transitionKey: 'go' })),
        },
        { key: 'bump_ok', name: 'Bump ok', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [eff({ key: 'bump', kind: 'update_row', table: counters, target: { lookup: { column: 'ref', value: '{{row.qty}}' } }, values: { hits: 5 } })] },
        { key: 'berth_it', name: 'Berth it', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [eff({ key: 'take', kind: 'fire_transition', table: berths, target: { lookup: { column: 'code', value: '{{row.code}}' } }, transitionKey: 'take' })] },
        { key: 'close_dock', name: 'Close dock', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [eff({ key: 'gate', kind: 'fire_transition', table: docks, target: { lookup: { column: 'code', value: '{{row.vehicle}}' } }, transitionKey: 'gate' })] },
      ],
      binding: { tableId: orders, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    // two workflows on one table whose automatic transitions fire each other's system_only transition forever
    pingpong = (await makeTable(ws, 'alice', 'pingpong', [colReq('text', { key: 'code', unique: true })])).id;
    const self = (transitionKey: string): CommitEffect => ({ key: 'kick', kind: 'fire_transition', table: pingpong, target: { lookup: { column: 'code', value: '{{row.code}}' } }, transitionKey });
    const ping = await makeWorkflow(ws, 'alice', {
      key: 'ping_wf',
      states: [st('s1', 'initial'), st('s2', 'normal'), st('done', 'final')],
      transitions: [
        { key: 'ping_auto', name: 'Ping', fromStateKey: 's1', toStateKey: 's2', isAutomatic: true },
        { key: 'ping_sys', name: 'Ping sys', fromStateKey: 's2', toStateKey: 's1', systemOnly: true },
      ],
      binding: { tableId: pingpong, statusColumn: { key: 'ping', label: 'Ping' } },
    });
    await makeWorkflow(ws, 'alice', {
      key: 'pong_wf',
      states: [st('t', 'initial'), st('u', 'normal'), st('done', 'final')],
      transitions: [
        { key: 'pong_auto', name: 'Pong', fromStateKey: 'u', toStateKey: 't', isAutomatic: true, commitEffects: [self('ping_sys')] },
        { key: 'pong_sys', name: 'Pong sys', fromStateKey: 't', toStateKey: 'u', systemOnly: true },
      ],
      binding: { tableId: pingpong, statusColumn: { key: 'pong', label: 'Pong' } },
    });
    // ping_wf v2 closes the loop (its target `pong_sys` is published only now)
    const draft = await as('alice').post(`/v1/workflows/${ping.workflowId}/draft`);
    expect(draft.status).toBe(200);
    const dv = (draft.body as { id: string }).id;
    const dg = (await as('alice').get(`/v1/workflow-versions/${dv}`)).body as { transitions: { id: string; key: string }[] };
    const patched = await as('alice').patch(`/v1/transitions/${dg.transitions.find((x) => x.key === 'ping_auto')!.id}`).send({ commitEffects: [self('pong_sys')] });
    expect(patched.status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${dv}/publish`)).status).toBeLessThan(300);
    const pcols = ((await as('alice').get(`/v1/tables/${pingpong}`)).body as { columns: { id: string; key: string }[] }).columns;
    pingStatusCol = pcols.find((c) => c.key === 'ping')!.id;
    pongStatusCol = pcols.find((c) => c.key === 'pong')!.id;
    ordersStatusCol = ((await as('alice').get(`/v1/tables/${orders}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  }, 180000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const newOrder = async (over: Record<string, unknown> = {}) => {
    const c = code('O');
    const row = await addRow(orders, { code: c, qty: 1, ...over });
    return { code: c, row, run: await startRun(orders, ordersStatusCol, row) };
  };
  const newVehicle = async (blocked = false) => {
    const c = code('V');
    const row = await addRow(vehicles, { code: c, blocked });
    return { code: c, row, run: await startRun(vehicles, vehiclesStatusCol, row) };
  };

  test("an effect's unique violation aborts the transition (nothing written)", async () => {
    const o = await newOrder();
    await addRow(reservations, { slot: o.code, note: 'taken' });
    const before = await snapshot(orders, o.row, o.run, [reservations]);
    const reservationsBefore = await count(reservations);
    const r = await fire(o.run, 'reserve');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('duplicate_key');
    // the REAL index of the column (a text unique column is the expression index `ux_<column hex>`), and the column is named
    const [slot] = await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'slot'`, [reservations]);
    expect(r.body.details).toMatchObject({ effect: 'mk', column: 'slot', constraint: `ux_${slot.id.replace(/-/g, '')}` });
    expect(await adminSql(`select 1 from pg_class where relname = $1`, [r.body.details.constraint])).toHaveLength(1);
    expect(await snapshot(orders, o.row, o.run, [reservations])).toEqual(before);
    expect(await count(reservations)).toBe(reservationsBefore);
    expect(await stateOf(o.run)).toBe('start');
  });

  test("an effect's violation of a composite table key is a 409 duplicate_key too (nothing written)", async () => {
    const o = await newOrder();
    await addRow(reservations, { slot: `${o.code}-other`, note: 'first' });
    const key = await as('alice').put(`/v1/tables/${reservations}/keys/note_slot`).send({ columns: ['note', 'slot'], where: { column: 'note', equals: 'first' } });
    expect(key.status).toBe(200);
    try {
      // the effect writes slot=<code>, note='first': distinct from the existing pair, so no collision yet
      const before = await snapshot(orders, o.row, o.run, [reservations]);
      expect((await as('alice').put(`/v1/tables/${reservations}/keys/note_only`).send({ columns: ['note'], liveOnly: true, where: { column: 'note', equals: 'first' } })).status).toBe(200);
      const r = await fire(o.run, 'reserve');
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('duplicate_key');
      expect(await snapshot(orders, o.row, o.run, [reservations])).toEqual(before);
    } finally {
      await as('alice').delete(`/v1/tables/${reservations}/keys/note_only`);
      await as('alice').delete(`/v1/tables/${reservations}/keys/note_slot`);
    }
  });

  test("a fired system_only transition's failing check aborts the parent with '<effect>/<check>'", async () => {
    const v = await newVehicle(true);
    const o = await newOrder({ vehicle: v.code });
    const before = await snapshot(orders, o.row, o.run, [vehicles]);
    const vBefore = await snapshot(vehicles, v.row, v.run);
    const r = await fire(o.run, 'dispatch');
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('checks_failed');
    expect(r.body.details.failures[0].key).toBe('assign_vehicle/vehicle_free');
    expect(await snapshot(orders, o.row, o.run, [vehicles])).toEqual(before);
    expect(await snapshot(vehicles, v.row, v.run)).toEqual(vBefore);
    expect(await stateOf(o.run)).toBe('start');
    expect(await stateOf(v.run)).toBe('available');
  });

  test('a fired system_only transition moves the target run as the workflow, with its own history row and the parent timeline', async () => {
    const v = await newVehicle(false);
    const o = await newOrder({ vehicle: v.code });
    const r = await fire(o.run, 'dispatch');
    expect(r.status).toBe(200);
    const steps = (r.body as TransitionResult).steps;
    expect(steps.find((s) => s.key === 'effect:assign_vehicle')).toMatchObject({ stage: 'commit', status: 'passed' });
    expect(await stateOf(o.run)).toBe('ready');
    expect(await stateOf(v.run)).toBe('assigned');
    expect((await rowValues(vehicles, v.row)).stage).toBe('assigned');
    const d = await detail(v.run);
    const hist = d.history.find((h) => h.kind === 'transition');
    expect(hist).toMatchObject({ actorKind: 'workflow', transitionKey: 'assign_vehicle' });
    expect(hist?.note).toMatch(/^Fired by run #\d+ dispatch \(effect assign_vehicle\)$/);
    expect((hist?.steps ?? []).some((s) => s.stage === 'checks')).toBe(true);
  });

  test('a fired key that is unavailable from the target run (or has no running run) is 409 conflict and nothing is written', async () => {
    const v = await newVehicle(false);
    const o = await newOrder({ vehicle: v.code });
    expect((await fire(o.run, 'dispatch')).status).toBe(200);
    // the vehicle is `assigned` now: a second order cannot assign it again
    const o2 = await newOrder({ vehicle: v.code });
    const before = await snapshot(orders, o2.row, o2.run, [vehicles]);
    const r = await fire(o2.run, 'dispatch');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
    expect(await snapshot(orders, o2.row, o2.run, [vehicles])).toEqual(before);
    // no such vehicle at all
    const o3 = await newOrder({ vehicle: 'nope' });
    expect((await fire(o3.run, 'dispatch')).status).toBe(409);
  });

  test('effects run in declared order, later ones link earlier results, a false condition skips, the timeline lists each', async () => {
    const o = await newOrder();
    const r = await fire(o.run, 'plan_all');
    expect(r.status).toBe(200);
    const steps = (r.body as TransitionResult).steps.filter((s) => s.key?.startsWith('effect:'));
    expect(steps.map((s) => [s.key, s.status])).toEqual([
      ['effect:first', 'passed'],
      ['effect:second', 'skipped'],
      ['effect:link', 'passed'],
      ['effect:stamp', 'passed'],
    ]);
    expect(steps.every((s) => typeof s.durationMs === 'number')).toBe(true);
    const slotCol = await pcol(reservations, 'slot');
    const made = await adminSql<{ id: string; slot: string; note: string }>(
      `select id, ${slotCol} as slot, ${await pcol(reservations, 'note')} as note from ${await physical(reservations)} where ${slotCol} like $1 order by ${slotCol}`,
      [`${o.code}-%`],
    );
    expect(made.map((m) => [m.slot, m.note])).toEqual([[`${o.code}-a`, `stamped ${o.code}-a`]]);
    const linkCol = await pcol(notes, 'reservation');
    const linked = await adminSql<{ r: string }>(`select ${linkCol} as r from ${await physical(notes)} where ${linkCol} = $1`, [made[0].id]);
    expect(linked).toHaveLength(1);
    // the run's own history row carries the same steps
    const hist = (await detail(o.run)).history.find((h) => h.kind === 'transition');
    expect((hist?.steps ?? []).filter((s) => s.key?.startsWith('effect:')).map((s) => s.key)).toEqual(['effect:first', 'effect:second', 'effect:link', 'effect:stamp']);
  });

  test('dryRun lists the effects as skipped and writes nothing', async () => {
    const o = await newOrder();
    const before = await snapshot(orders, o.row, o.run, [reservations, notes]);
    const reservationsBefore = await count(reservations);
    const r = await fire(o.run, 'plan_all', { input: {}, dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body.committed).toBe(false);
    const eff = (r.body as TransitionResult).steps.filter((s) => s.key?.startsWith('effect:'));
    expect(eff.map((s) => s.key).sort()).toEqual(['effect:first', 'effect:link', 'effect:second', 'effect:stamp']);
    expect(eff.every((s) => s.status === 'skipped')).toBe(true);
    expect(await snapshot(orders, o.row, o.run, [reservations, notes])).toEqual(before);
    expect(await count(reservations)).toBe(reservationsBefore);
  });

  test('a user can never fire a system_only transition, and it is not in available-transitions', async () => {
    const v = await newVehicle(false);
    const r = await fire(v.run, 'assign_vehicle');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('transition_role');
    expect(await stateOf(v.run)).toBe('available');
    const dry = await fire(v.run, 'assign_vehicle', { input: {}, dryRun: true });
    expect(dry.status).toBe(403);
    const avail = await as('alice').get(`/v1/runs/${v.run}/available-transitions`);
    expect((avail.body as { key: string }[]).map((x) => x.key)).not.toContain('assign_vehicle');
  });

  test('effect conditions and values are evaluated over the locked row (a change the version check cannot see)', async () => {
    const o = await newOrder({ qty: 3 });
    const qtyCol = await pcol(orders, 'qty');
    const peer = await newOrder({ qty: 0 });
    await adminSql(`update ${await physical(orders)} set ${await pcol(orders, 'peer')} = $2 where id = $1`, [o.row, peer.code]);
    // `touch` copies row.qty onto the peer; move the run into `ready` first (no hook yet)
    expect((await fire(o.run, 'to_ready')).status).toBe(200);
    hooks.afterPlan = async () => {
      await adminSql(`update ${await physical(orders)} set ${qtyCol} = 7 where id = $1`, [o.row]);
    };
    const r = await fire(o.run, 'touch');
    expect(r.status).toBe(200);
    expect((await rowValues(orders, peer.row)).qty).toBe(7);
  });

  test('a condition that is false on the locked value skips the effect', async () => {
    const peer = await newOrder({ qty: 5 });
    const o = await newOrder({ qty: 3, peer: peer.code });
    hooks.afterPlan = async () => {
      await adminSql(`update ${await physical(orders)} set ${await pcol(orders, 'qty')} = 0 where id = $1`, [o.row]);
    };
    const r = await fire(o.run, 'guarded');
    expect(r.status).toBe(200);
    expect((r.body as TransitionResult).steps.find((s) => s.key === 'effect:push')?.status).toBe('skipped');
    expect((await rowValues(orders, peer.row)).qty).toBe(5);
  });

  test('lockRows is called once with the own row and every target before any write', async () => {
    const rw = t.app.get(RowWriter);
    const lock = jest.spyOn(rw, 'lockRows');
    const write = jest.spyOn(rw, 'write');
    try {
      const peer = await newOrder({ qty: 0 });
      const o = await newOrder({ qty: 4, peer: peer.code });
      lock.mockClear();
      write.mockClear();
      expect((await fire(o.run, 'guarded')).status).toBe(200);
      expect(lock).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalled();
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...write.mock.invocationCallOrder));
      const refs = lock.mock.calls[0][1] as { tableId: string; rowId: string }[];
      expect(refs).toEqual(expect.arrayContaining([{ tableId: orders, rowId: o.row }, { tableId: orders, rowId: peer.row }]));
    } finally {
      lock.mockRestore();
      write.mockRestore();
    }
  });

  test('every lock is taken before the first effect condition or value is evaluated (PipelineHooks.afterLock)', async () => {
    const rw = t.app.get(RowWriter);
    const order: string[] = [];
    const real = rw.lockRows.bind(rw);
    const lock = jest.spyOn(rw, 'lockRows').mockImplementation(async (...a: Parameters<RowWriter['lockRows']>) => {
      order.push('lockRows');
      await real(...a);
      order.push('lockRows:done');
    });
    const write = jest.spyOn(rw, 'write');
    try {
      const peer = await newOrder({ qty: 0 });
      const o = await newOrder({ qty: 4, peer: peer.code });
      order.length = 0;
      write.mockClear();
      hooks.afterPlan = async () => void order.push('plan');
      hooks.afterLock = async () => {
        // nothing is evaluated or written yet: no write has been made, the peer still has its old value
        order.push(`afterLock(writes=${write.mock.calls.length})`);
        expect((await rowValues(orders, peer.row)).qty).toBe(0);
      };
      const r = await fire(o.run, 'guarded');
      expect(r.status).toBe(200);
      expect(order).toEqual(['plan', 'lockRows', 'lockRows:done', 'afterLock(writes=0)']);
      expect(write).toHaveBeenCalled(); // the effects ran, after the hook
      expect((await rowValues(orders, peer.row)).qty).not.toBe(0);
    } finally {
      lock.mockRestore();
      write.mockRestore();
    }
  });

  test('opposite-order transitions on two rows never deadlock (never 500 / 40P01)', async () => {
    const a = await newOrder({ qty: 1 });
    const b = await newOrder({ qty: 2 });
    const peerCol = await pcol(orders, 'peer');
    await adminSql(`update ${await physical(orders)} set ${peerCol} = $2 where id = $1`, [a.row, b.code]);
    await adminSql(`update ${await physical(orders)} set ${peerCol} = $2 where id = $1`, [b.row, a.code]);
    expect((await fire(a.run, 'to_ready')).status).toBe(200);
    expect((await fire(b.run, 'to_ready')).status).toBe(200);
    const before = await deadlocks();
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => fire(i % 2 ? a.run : b.run, 'touch')));
    expect(res.map((r) => r.status).filter((s) => ![200, 409].includes(s))).toEqual([]);
    expect(res.some((r) => r.status === 200)).toBe(true);
    expect(await deadlocks(before)).toBe(before);
  }, 60_000);

  test('a linkColumn target set by the transition\'s own form input is planned and locked up front, in the single lockRows call', async () => {
    const rw = t.app.get(RowWriter);
    const lock = jest.spyOn(rw, 'lockRows');
    const write = jest.spyOn(rw, 'write');
    try {
      const v = await newVehicle(false);
      const o = await newOrder(); // no vehicle_link yet: the transition's input sets it
      lock.mockClear();
      write.mockClear();
      const r = await fire(o.run, 'link_dispatch', { input: { vehicle_link: v.row } });
      expect(r.status).toBe(200);
      expect(await stateOf(v.run)).toBe('assigned');
      expect(lock).toHaveBeenCalledTimes(1);
      expect(lock.mock.calls[0][1]).toEqual(expect.arrayContaining([{ tableId: orders, rowId: o.row }, { tableId: vehicles, rowId: v.row }]));
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...write.mock.invocationCallOrder));
    } finally {
      lock.mockRestore();
      write.mockRestore();
    }
  });

  test('linkColumn dispatch: an already set link fires the linked vehicle run (one lockRows call, before any write)', async () => {
    const rw = t.app.get(RowWriter);
    const lock = jest.spyOn(rw, 'lockRows');
    const write = jest.spyOn(rw, 'write');
    try {
      const v = await newVehicle(false);
      const o = await newOrder({ vehicle_link: v.row });
      lock.mockClear();
      write.mockClear();
      expect((await fire(o.run, 'preset_dispatch')).status).toBe(200);
      expect(await stateOf(v.run)).toBe('assigned');
      expect(lock).toHaveBeenCalledTimes(1);
      expect(lock.mock.calls[0][1]).toEqual(expect.arrayContaining([{ tableId: orders, rowId: o.row }, { tableId: vehicles, rowId: v.row }]));
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
    } finally {
      lock.mockRestore();
      write.mockRestore();
    }
  });

  test('a linked vehicle without a running run is 409 conflict and writes nothing', async () => {
    const c = code('V');
    const vehicle = await addRow(vehicles, { code: c, blocked: false }); // no run started on it
    const o = await newOrder({ vehicle_link: vehicle });
    const before = await snapshot(orders, o.row, o.run, [vehicles]);
    const r = await fire(o.run, 'preset_dispatch');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
    expect(await snapshot(orders, o.row, o.run, [vehicles])).toEqual(before);
    expect(await stateOf(o.run)).toBe('start');
  });

  test('publish validates the effects: a non-system_only target is reported by /validate and refuses the publish', async () => {
    const plain = await makeWorkflow(ws, 'alice', {
      key: ident('plain_wf'),
      states: [st('s', 'initial'), st('done', 'final')],
      transitions: [{ key: 'open', name: 'Open', fromStateKey: 's', toStateKey: 'done' }],
      binding: { tableId: reservations, statusColumn: { key: 'plain_state', label: 'Plain' } },
    });
    const draft = await as('alice').post(`/v1/workflows/${plain.workflowId}/draft`);
    expect(draft.status).toBe(200);
    const versionId = (draft.body as { id: string }).id;
    const bad = await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({
      key: 'bad',
      name: 'Bad',
      fromStateKey: 's',
      toStateKey: 'done',
      commitEffects: [{ key: 'f', kind: 'fire_transition', table: reservations, target: { lookup: { column: 'slot', value: 'x' } }, transitionKey: 'open' }],
    });
    expect(bad.status).toBeLessThan(300);
    const report = await as('alice').post(`/v1/workflow-versions/${versionId}/validate`);
    expect(report.status).toBe(200);
    expect((report.body as { problems: { code: string }[] }).problems.map((p) => p.code)).toContain('effect_not_system_only');
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBe(422);
  });

  test('a draft that adds a system_only transition and fires it on its OWN workflow validates and publishes (the draft, not the published version, is the target)', async () => {
    const selfs = (await makeTable(ws, 'alice', ident('selfs'), [colReq('text', { key: 'code', unique: true })])).id;
    const wf = await makeWorkflow(ws, 'alice', {
      key: ident('self_wf'),
      states: [st('a', 'initial'), st('b', 'final')],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'a', toStateKey: 'b' }],
      binding: { tableId: selfs, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const draft = await as('alice').post(`/v1/workflows/${wf.workflowId}/draft`);
    const dv = (draft.body as { id: string }).id;
    const sys = await as('alice').post(`/v1/workflow-versions/${dv}/transitions`).send({ key: 'sys', name: 'Sys', fromStateKey: 'a', toStateKey: 'b', systemOnly: true });
    expect(sys.status).toBeLessThan(300);
    const kick = await as('alice').post(`/v1/workflow-versions/${dv}/transitions`).send({
      key: 'kick',
      name: 'Kick',
      fromStateKey: 'a',
      toStateKey: 'b',
      commitEffects: [{ key: 'k', kind: 'fire_transition', table: selfs, target: { lookup: { column: 'code', value: '{{row.code}}' } }, transitionKey: 'sys' }],
    });
    expect(kick.status).toBeLessThan(300);
    const report = await as('alice').post(`/v1/workflow-versions/${dv}/validate`);
    expect((report.body as { problems: { level: string; code: string }[] }).problems.filter((p) => p.level === 'error')).toEqual([]);
    expect((await as('alice').post(`/v1/workflow-versions/${dv}/publish`)).status).toBeLessThan(300);
  });

  test('fan-out: one transition fires 10 runs with 3 automatic hops each; every run completes, none fails (25 hops per run)', async () => {
    const tag = code('FAN');
    const runs: string[] = [];
    for (let i = 0; i < 10; i++) {
      const row = await addRow(fanout, { code: `${tag}-${i}` });
      runs.push(await startRun(fanout, fanStatusCol, row));
    }
    const o = await newOrder({ vehicle: tag });
    const r = await fire(o.run, 'fan_out');
    expect(r.status).toBe(200);
    expect(await Promise.all(runs.map(stateOf))).toEqual(runs.map(() => 'g4'));
    expect(await Promise.all(runs.map(statusOfRun))).toEqual(runs.map(() => 'completed'));
  });

  test('a duplicate on a NUMBER unique column reports a constraint name that exists in pg_class', async () => {
    const ref = Number(`8${Date.now() % 100000}${++n}`);
    await addRow(counters, { ref, hits: 0 });
    const o = await newOrder({ qty: ref });
    const r = await fire(o.run, 'dup_counter');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('duplicate_key');
    expect(r.body.details).toMatchObject({ effect: 'mk', column: 'ref' });
    // the index of a column created on an empty table is `ux_<hex>` although its index_status is 'ready': the name is the real one
    expect(await adminSql(`select 1 from pg_class where relname = $1`, [r.body.details.constraint])).toHaveLength(1);
    expect(await stateOf(o.run)).toBe('start');
  });

  test('a lookup value the column type cannot hold finds nothing: 409 conflict, never a 500', async () => {
    const o = await newOrder();
    const before = await snapshot(orders, o.row, o.run, [counters]);
    const r = await fire(o.run, 'bump_bad'); // counters.ref is a number column, the value is 'O-<n>'
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
    expect(await snapshot(orders, o.row, o.run, [counters])).toEqual(before);
    expect(await stateOf(o.run)).toBe('start');
    // a value that fits the type finds its row
    const ref = Number(`9${Date.now() % 100000}${++n}`);
    const counter = await addRow(counters, { ref, hits: 0 });
    const ok = await newOrder({ qty: ref });
    expect((await fire(ok.run, 'bump_ok')).status).toBe(200);
    expect((await rowValues(counters, counter)).hits).toBe(5);
  });

  test('an ARCHIVED lookup target resolves to nothing: 409 conflict, and it is never written', async () => {
    const peer = await newOrder({ qty: 4 });
    const o = await newOrder({ qty: 9, peer: peer.code });
    expect((await fire(o.run, 'to_ready')).status).toBe(200);
    await adminSql(`update ${await physical(orders)} set archived_at = now() where id = $1`, [peer.row]);
    const before = await snapshot(orders, o.row, o.run, [orders]);
    const r = await fire(o.run, 'touch');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
    expect(await snapshot(orders, o.row, o.run, [orders])).toEqual(before);
    expect(await stateOf(o.run)).toBe('ready');
  });

  test('a target archived between the plan and the locks is 409 conflict, not an insert', async () => {
    const peer = await newOrder({ qty: 4 });
    const o = await newOrder({ qty: 9, peer: peer.code });
    expect((await fire(o.run, 'to_ready')).status).toBe(200);
    const total = await count(orders);
    hooks.afterPlan = async () => {
      await adminSql(`update ${await physical(orders)} set archived_at = now() where id = $1`, [peer.row]);
    };
    const r = await fire(o.run, 'touch');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('conflict');
    expect(await count(orders)).toBe(total);
    expect(Number((await adminSql<{ q: string }>(`select ${await pcol(orders, 'qty')} as q from ${await physical(orders)} where id = $1`, [peer.row]))[0].q)).toBe(4);
  });

  test('a cross-workspace value resolves to nothing: a vehicle of ANOTHER workspace is never found or fired', async () => {
    const other = (await makeWorkspace('alice')).id;
    const ovehicles = (await makeTable(other, 'alice', 'vehicles', [colReq('text', { key: 'code', unique: true }), colReq('checkbox', { key: 'blocked' })])).id;
    await makeWorkflow(other, 'alice', {
      key: 'veh_wf',
      states: [st('available', 'initial'), st('assigned', 'normal'), st('done', 'final')],
      transitions: [{ key: 'assign_vehicle', name: 'Assign vehicle', fromStateKey: 'available', toStateKey: 'assigned', systemOnly: true }],
      binding: { tableId: ovehicles, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const ocode = code('XV');
    const orow = await addRow(ovehicles, { code: ocode, blocked: false });
    const ostatus = ((await as('alice').get(`/v1/tables/${ovehicles}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    const orun = await startRun(ovehicles, ostatus, orow);
    const o = await newOrder({ vehicle: ocode }); // the code exists only in the other workspace
    const before = await snapshot(orders, o.row, o.run, [vehicles]);
    const r = await fire(o.run, 'dispatch');
    expect(r.status).toBe(409);
    expect(await snapshot(orders, o.row, o.run, [vehicles])).toEqual(before);
    expect(await stateOf(orun)).toBe('available');
  });

  test("the fired run's own automatic transitions follow the commit (system actor, its history)", async () => {
    const c = code('B');
    const berth = await addRow(berths, { code: c });
    const brun = await startRun(berths, berthStatusCol, berth);
    const o = await newOrder({ code: c });
    expect((await fire(o.run, 'berth_it')).status).toBe(200);
    expect(await stateOf(o.run)).toBe('ready');
    expect(await stateOf(brun)).toBe('done');
    expect(await statusOfRun(brun)).toBe('completed');
    const d = await detail(brun);
    expect(d.history.filter((h) => h.kind === 'transition').map((h) => [h.transitionKey, h.actorKind])).toEqual([['take', 'workflow'], ['settle', 'system']]);
  });

  test("a target run pinned to a version where the transition was NOT system_only is refused at run time (effect_not_system_only)", async () => {
    // `dockRun` started on dock_wf v1 (`gate` plain); v2, published since, made `gate` system_only, which is what ord_wf validated against
    const o = await newOrder({ vehicle: 'DOCK-1' });
    const before = await snapshot(orders, o.row, o.run, [docks]);
    const r = await fire(o.run, 'close_dock');
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
    expect(problemCodes(r)).toContain('effect_not_system_only');
    expect(await snapshot(orders, o.row, o.run, [docks])).toEqual(before);
    expect(await stateOf(dockRun)).toBe('open');
    expect(await stateOf(o.run)).toBe('start');
  });

  describe('runtime limits of an effect chain (versions published after the parent was validated)', () => {
    const chainWf = async (key: string, table: string, statusKey: string, transitions: object[], initial: string, other: string) =>
      makeWorkflow(ws, 'alice', { key, states: [st(initial, 'initial'), st(other, 'normal'), st('done', 'final')], transitions: transitions as never, binding: { tableId: table, statusColumn: { key: statusKey, label: statusKey } } });
    const sysT = (key: string, from: string, to: string, effects: CommitEffect[] = []) => ({ key, name: key, fromStateKey: from, toStateKey: to, systemOnly: true, commitEffects: effects });
    const kick = (transitionKey: string, table: string): CommitEffect => ({ key: `to_${transitionKey}`, kind: 'fire_transition', table, target: { lookup: { column: 'code', value: '{{row.code}}' } }, transitionKey });
    const statusColOf = async (table: string, key: string): Promise<string> =>
      ((await as('alice').get(`/v1/tables/${table}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === key)!.id;

    test('a chain deeper than 3 fired transitions is refused at run time (effect_depth) and nothing is written', async () => {
      const tb = (await makeTable(ws, 'alice', ident('chain'), [colReq('text', { key: 'code', unique: true })])).id;
      // leaves first (each publish sees the leaf below it), then every level gets its effect: no publish ever sees a chain deeper than 3
      const w4 = await chainWf(ident('cw4'), tb, 's4', [sysT('k4', 'p4', 'q4')], 'p4', 'q4');
      const w3 = await chainWf(ident('cw3'), tb, 's3', [sysT('k3', 'p3', 'q3')], 'p3', 'q3');
      const w2 = await chainWf(ident('cw2'), tb, 's2', [sysT('k2', 'p2', 'q2')], 'p2', 'q2');
      const w1 = await chainWf(ident('cw1'), tb, 's1', [sysT('k1', 'p1', 'q1')], 'p1', 'q1');
      const w0 = await chainWf(ident('cw0'), tb, 's0', [{ key: 'k0', name: 'k0', fromStateKey: 'p0', toStateKey: 'q0', commitEffects: [kick('k1', tb)] }], 'p0', 'q0');
      await redraft(w3.workflowId, 'k3', { commitEffects: [kick('k4', tb)] });
      await redraft(w2.workflowId, 'k2', { commitEffects: [kick('k3', tb)] });
      await redraft(w1.workflowId, 'k1', { commitEffects: [kick('k2', tb)] });
      void w4;
      const row = await addRow(tb, { code: code('CH') });
      const runs: string[] = [];
      for (const s of ['s4', 's3', 's2', 's1', 's0']) runs.push(await startRun(tb, await statusColOf(tb, s), row));
      const own = runs[4];
      const before = await snapshot(tb, row, own);
      const r = await fire(own, 'k0');
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_definition');
      expect(problemCodes(r)).toContain('effect_depth');
      expect(await snapshot(tb, row, own)).toEqual(before);
      for (const id of runs) expect(await statusOfRun(id)).toBe('running');
    });

    test('more than 10 effects over the whole tree are refused at run time (effect_limit)', async () => {
      const tb = (await makeTable(ws, 'alice', ident('lim'), [colReq('text', { key: 'code', unique: true })])).id;
      const lb = await chainWf(ident('lb'), tb, 'sb', [sysT('kb', 'pb', 'qb')], 'pb', 'qb');
      await chainWf(ident('la'), tb, 'sa', [{ key: 'ka', name: 'ka', fromStateKey: 'pa', toStateKey: 'qa', commitEffects: [kick('kb', tb)] }], 'pa', 'qa');
      const ten: CommitEffect[] = Array.from({ length: 10 }, (_, i) => ({ key: `c${i}`, kind: 'create_row', table: reservations, values: { slot: `{{row.code}}-lim-${i}` } }));
      await redraft(lb.workflowId, 'kb', { commitEffects: ten });
      const row = await addRow(tb, { code: code('LM') });
      await startRun(tb, await statusColOf(tb, 'sb'), row);
      const own = await startRun(tb, await statusColOf(tb, 'sa'), row);
      const before = await snapshot(tb, row, own, [reservations]);
      const r = await fire(own, 'ka');
      expect(r.status).toBe(422);
      expect(problemCodes(r)).toContain('effect_limit');
      expect(await snapshot(tb, row, own, [reservations])).toEqual(before);
    });
  });

  test('automatic transitions that fire each other through effects terminate: the offending run fails, history stays bounded', async () => {
    const row = await addRow(pingpong, { code: code('PP') });
    const pong = await startRun(pingpong, pongStatusCol, row); // pong_auto needs `u`: nothing happens yet
    const ping = await startRun(pingpong, pingStatusCol, row); // ping_auto -> fires pong_sys -> pong_auto -> fires ping_sys -> ...
    const status = async (id: string) => (await adminSql<{ status: string }>(`select status from workflow_runs where id = $1`, [id]))[0].status;
    const statuses = [await status(ping), await status(pong)];
    expect(statuses).toContain('failed');
    const hist = await adminSql<{ n: string; note: string | null }>(`select count(*) as n, max(note) filter (where kind = 'step') as note from run_history where run_id in ($1, $2)`, [ping, pong]);
    expect(Number(hist[0].n)).toBeLessThanOrEqual(80);
    expect(hist[0].note).toMatch(/looped more than 25 times|levels deep/i);
  }, 30000);
});
