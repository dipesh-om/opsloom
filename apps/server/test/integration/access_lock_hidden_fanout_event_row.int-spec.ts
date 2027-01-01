// ACCESS-LOCK-HIDDEN-FANOUT-EVENT-BASEPAYLOAD: an event invoker (fan-out or plain) may not copy a cell of the EMITTING row the saver cannot read.
//
// Tables:
//   EMITTING table = `ev_emit_rows` (code, secret, priv). Its workflow `ev_w1` is bound to it and has a state lock hiding `secret` from members in `review`;
//   the member role reads `code` and `secret` but has `priv` hidden at ROLE level (no state involved).
//   `ev_w1` has an event emitter on entering `review` with an EMPTY payloadMapping, so the event payload is `{...run.context, row: <the whole row>}`:
//   `event.row.secret` holds the state-hidden value, `event.row.priv` the role-hidden one.
//   FAN-OUT table = `ev_fan_rows` (name): a different table, fully readable by carol. The fan-out invoker's `config.fanOut.tableId` is this one.
//   A second emitting table `ev_emit2_rows` (hid, role-hidden for members) is bound to `ev_w3`, whose only emitter (event type `ev.off`) is DISABLED.
//   Round 3: the emitting table also has `loc` (location) and `tags` (multi_select), both role-hidden; `ev_w4` (table `ev_map_rows`, hidden `msecret`) emits type `ev.map` with
//   the MAPPING {sec: '$.row.msecret'}. An invoker is refused when it READS any unreadable cell of what the emitters really publish (sub-paths, list indexes, the mapped key),
//   through any of its readers (inputMapping, config.input, keyTemplate, filterRowsBy, a signal's correlationPath).
//   Round 4: `ev_w5` is UNBOUND (no table) with an empty-mapping emitter of `ev.ctx`, fed by a row_created invoker: its context holds the trigger row. `ev_w6` (bound to ev_map_rows) emits `ev.ctx2` with {f: $.run.context.extra}.
//   Round 5: `ev.two` has two emitting tables (ev_two_a: masked `m`; ev_map_rows via ev_w10: hidden `msecret`); X and Y are event invokers (event type ev.direct) fed ONLY by `invoker`-target emitters (ev_w11 by id, ev_w12 by the UPPER-CASE id).
// carol is a plain member (non-manager) with design right on `ev_w2`; alice is the manager.
//
// A fan-out child gets `{ event: <event payload>, row: <fan-out row>, ... }`, a plain event invoker's run gets the event payload itself (`payload.row`); an empty
// mapping passes all of it. Each is saved by carol: expected a 422 naming the leak, and (if ever saved) no child run holding the value. Oracle: `fromEvent.filterRowsBy`.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const EVENT = 'ev.row';

describe('[security] [access] an event fan-out does not copy a state-hidden cell of the EMITTING row (event.row)', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let emitTable: string;
  let fanTable: string;
  let w1: string;
  let w2: string;
  let w5: string;
  let directX: string;
  let directY: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'ev_emit_rows', [
      colReq('text', { key: 'code' }),
      colReq('text', { key: 'secret' }),
      colReq('text', { key: 'priv' }),
      colReq('location', { key: 'loc' }),
      colReq('multi_select', { key: 'tags' }),
    ]);
    emitTable = T.id;
    // carol may view the emitting table: code and secret read; priv hidden at ROLE level (the state lock below hides secret)
    await setGrant(ws, emitTable, 'member', ['view']);
    await setColumnLevel(ws, emitTable, 'code', 'member', 'read');
    await setColumnLevel(ws, emitTable, 'secret', 'member', 'read');
    await setColumnLevel(ws, emitTable, 'priv', 'member', 'hidden');
    // an OBJECT cell and a LIST cell, hidden at role level: a string canary never saw `loc.lat` / `tags.0`
    await setColumnLevel(ws, emitTable, 'loc', 'member', 'hidden');
    await setColumnLevel(ws, emitTable, 'tags', 'member', 'hidden');
    const F = await makeTable(ws, 'alice', 'ev_fan_rows', [colReq('text', { key: 'name' })]);
    fanTable = F.id;
    // carol may view the whole fan-out table (a fan-out needs every row visible to the saver)
    await setGrant(ws, fanTable, 'member', ['view']);
    await setColumnLevel(ws, fanTable, 'name', 'member', 'edit');
    expect((await as('alice').post(`/v1/tables/${fanTable}/rows`).send({ values: { name: 'target' } })).status).toBe(201);
    // the event type (payloadSchema is required by the route; null = any payload)
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: EVENT, name: 'ev row', payloadSchema: null })).status).toBe(201);
    w1 = (
      await makeWorkflow(ws, 'alice', {
        key: 'ev_w1',
        states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
        transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
        binding: { tableId: emitTable, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
        emitters: [{ emitOn: 'state_enter', stateKey: 'review', target: 'event', config: { eventType: EVENT }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }] as never,
      })
    ).workflowId;
    w2 = (await makeWorkflow(ws, 'alice', { key: 'ev_w2', states: [st('start', 'initial'), st('done', 'final')], transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }] })).workflowId;
    // a second emitting table whose ONLY emitter (type `ev.off`) is disabled: it must not count as an emitting table
    const T2 = await makeTable(ws, 'alice', 'ev_emit2_rows', [colReq('text', { key: 'hid' })]);
    await setColumnLevel(ws, T2.id, 'hid', 'member', 'hidden');
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'ev.off', name: 'ev off', payloadSchema: null })).status).toBe(201);
    await makeWorkflow(ws, 'alice', {
      key: 'ev_w3',
      states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
      transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
      binding: { tableId: T2.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
      emitters: [{ emitOn: 'state_enter', stateKey: 'review', target: 'event', config: { eventType: 'ev.off' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: false }] as never,
    });
    // a MAPPED emitter: its payload carries the hidden cell under another key (`sec`); its table is a different one (second emitting table)
    const T3 = await makeTable(ws, 'alice', 'ev_map_rows', [colReq('text', { key: 'msecret' })]);
    await setColumnLevel(ws, T3.id, 'msecret', 'member', 'hidden');
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'ev.map', name: 'ev map', payloadSchema: null })).status).toBe(201);
    await makeWorkflow(ws, 'alice', {
        key: 'ev_w4',
        states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
        transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
        binding: { tableId: T3.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
        emitters: [{ emitOn: 'state_enter', stateKey: 'review', target: 'event', config: { eventType: 'ev.map' }, condition: null, payloadMapping: { sec: '$.row.msecret' }, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }] as never,
    });
    // an UNBOUND workflow (no table) with an enabled event emitter and an EMPTY mapping emits its run CONTEXT; a row_created invoker (alice) feeds it the trigger row
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'ev.ctx', name: 'ev ctx', payloadSchema: null })).status).toBe(201);
    w5 = (
      await makeWorkflow(ws, 'alice', {
        key: 'ev_w5',
        states: [st('start', 'initial'), st('done', 'final')],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        emitters: [{ emitOn: 'state_enter', stateKey: 'start', target: 'event', config: { eventType: 'ev.ctx' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }] as never,
      })
    ).workflowId;
    const feed = await as('alice').post(`/v1/workflows/${w5}/invokers`).send({ kind: 'row_created', mode: 'start', tableId: emitTable, config: {}, inputMapping: { row: '$.payload.row' } });
    expect(feed.status).toBe(201);
    // a BOUND workflow whose emitter reads the run context (a function / earlier stage fills it): the same wildcard
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'ev.ctx2', name: 'ev ctx2', payloadSchema: null })).status).toBe(201);
    await makeWorkflow(ws, 'alice', {
      key: 'ev_w6',
      states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
      transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
      binding: { tableId: T3.id, statusColumn: { key: 'stage6', label: 'Stage' }, startPolicy: 'manual' },
      emitters: [{ emitOn: 'state_enter', stateKey: 'review', target: 'event', config: { eventType: 'ev.ctx2' }, condition: null, payloadMapping: { f: '$.run.context.extra' }, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }] as never,
    });
    const secretId = T.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${w1}/state-locks`).send([{ stateKey: 'review', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${w2}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);

    // round 5. (a) TWO emitting tables of ONE event type `ev.two`: the first (ev_two_a) has nothing hidden but a MASKED cell, the second (ev_map_rows via ev_w10) a hidden one
    const TA = await makeTable(ws, 'alice', 'ev_two_a', [colReq('text', { key: 'a' }), colReq('text', { key: 'm' })]);
    await setGrant(ws, TA.id, 'member', ['view']);
    await setColumnLevel(ws, TA.id, 'a', 'member', 'read');
    await setColumnLevel(ws, TA.id, 'm', 'member', 'masked');
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'ev.two', name: 'ev two', payloadSchema: null })).status).toBe(201);
    const twoEmitter = { emitOn: 'state_enter', stateKey: 'review', target: 'event', config: { eventType: 'ev.two' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
    const flow = { states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')], transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }] };
    await makeWorkflow(ws, 'alice', { key: 'ev_w9', ...flow, binding: { tableId: TA.id, statusColumn: { key: 'stage9', label: 'Stage' }, startPolicy: 'manual' }, emitters: [twoEmitter] as never });
    await makeWorkflow(ws, 'alice', { key: 'ev_w10', ...flow, binding: { tableId: T3.id, statusColumn: { key: 'stage10', label: 'Stage' }, startPolicy: 'manual' }, emitters: [twoEmitter] as never });
    // (b) emitters with target `invoker` that name an event invoker directly (X: lower-case id; Y: UPPER-CASE id, which the delivery casts the same way)
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'ev.direct', name: 'ev direct', payloadSchema: null })).status).toBe(201);
    const mk = async (): Promise<string> => {
      const r = await as('alice').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', config: { eventType: 'ev.direct' }, inputMapping: { c: 'fixed' } });
      expect(r.status).toBe(201);
      return (r.body as { id: string }).id;
    };
    directX = await mk();
    directY = await mk();
    const directEmitter = (id: string) => ({ emitOn: 'state_enter', stateKey: 'review', target: 'invoker', config: { invokerId: id }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true });
    await makeWorkflow(ws, 'alice', { key: 'ev_w11', ...flow, binding: { tableId: T3.id, statusColumn: { key: 'stage11', label: 'Stage' }, startPolicy: 'manual' }, emitters: [directEmitter(directX)] as never });
    await makeWorkflow(ws, 'alice', { key: 'ev_w12', ...flow, binding: { tableId: T3.id, statusColumn: { key: 'stage12', label: 'Stage' }, startPolicy: 'manual' }, emitters: [directEmitter(directY.toUpperCase())] as never });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** An event FAN-OUT invoker (`fanOutExtra`: more of config.fanOut, e.g. fromEvent). `inputMapping` undefined is omitted from the body (no mapping). */
  const invoker = (user: 'alice' | 'carol', inputMapping: Record<string, unknown> | undefined, fanOutExtra: Record<string, unknown> = {}, eventType = EVENT) =>
    as(user).post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', config: { eventType, fanOut: { tableId: fanTable, keyTemplate: 'ev-{{rowId}}-{{eventId}}', ...fanOutExtra } }, inputMapping });
  /** A PLAIN event invoker (no fanOut): the run's payload is the event payload itself, the emitting row is `payload.row`. */
  const plainInvoker = (user: 'alice' | 'carol', inputMapping: Record<string, unknown> | undefined, eventType = EVENT) =>
    as(user).post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', config: { eventType }, inputMapping });
  const LEAK_MSG = 'which a workflow state or your role hides from you';

  /** The save is refused with the leak message; if it was saved anyway, emit a row holding `value` in every hidden cell and no child run may hold it. */
  const expectRefused = async (r: { status: number; body: unknown }, value: string): Promise<void> => {
    let leaked: boolean | null = null;
    if (r.status === 201) {
      await emitRow('EVCODE-X', value, value);
      leaked = (await runsHolding(value)) > 0;
      await as('carol').delete(`/v1/invokers/${(r.body as { id: string }).id}`);
    }
    expect(leaked).not.toBe(true); // red if the leak is real: the hidden cell reached a child run
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain(LEAK_MSG);
  };

  /** alice runs ev_w1 on a new row with these values and moves it into `review`: the emitter raises the event; the fan-out children start. */
  const emitRow = async (code: string, secret: string, priv = 'PRIV-none'): Promise<void> => {
    const run = await as('alice')
      .post(`/v1/workflows/${w1}/runs`)
      .send({ input: {}, createRow: { code, secret, priv, loc: { lat: 12.97, lng: 77.59, accuracy: 14.6, captured_at: '2026-10-12T00:00:00Z' }, tags: ['a', 'b'] } });
    expect(run.status).toBe(201);
    expect((await as('alice').post(`/v1/runs/${(run.body as { id: string }).id}/transitions/submit`).send({ input: {} })).status).toBe(200);
    for (let i = 0; i < 8; i++) {
      await drainQueue('wb_events', { maxRounds: 20 });
      await drainQueue('wb_jobs', { maxRounds: 100, ignoreDelay: true });
    }
  };
  /** How many child runs of ev_w2 hold `needle` anywhere in their row (input, context, ...). */
  const runsHolding = async (needle: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs r where r.workflow_id = $1 and to_jsonb(r)::text like $2`, [w2, `%${needle}%`]))[0]!.n);

  test('positive control: a VISIBLE event.row column maps fine and the child run holds it', async () => {
    const r = await invoker('carol', { c: '$.payload.event.row.code' });
    expect(r.status).toBe(201);
    await emitRow('EVCODE-1001', 'EVSECRET-1002');
    expect(await runsHolding('EVCODE-1001')).toBeGreaterThan(0); // the whole pipeline works, so a missing secret below is meaningful
    expect((await as('carol').delete(`/v1/invokers/${(r.body as { id: string }).id}`)).status).toBe(204);
  });

  // leak (1) and the spellings of the first rounds: every way to name the state-hidden `secret`, or the whole row/event/payload, of the emitting row
  test.each([
    ['a $.payload.event.row.<hidden> copy', '$.payload.event.row.secret'],
    ['a {{payload.event.row.<hidden>}} token inside text', 'x {{payload.event.row.secret}} y'],
    ['a {{$.payload.event.row.<hidden>}} token', '{{$.payload.event.row.secret}}'],
    ['a $. copy with a trailing space', '$.payload.event.row.secret '],
    ['the whole row', '$.payload.event.row'],
    ['the whole event', '$.payload.event'],
    ['the whole event as a token', '{{payload.event}}'],
    ['the whole payload', '$.payload'],
  ])('carol (no manage), fan-out: %s is refused with the leak message; if it is saved the child run must not hold the value', async (_name, mapping) => {
    await expectRefused(await invoker('carol', { s: mapping }), `EVSECRET-${Math.abs(mapping.length * 7919)}`);
  });

  test('carol, fan-out: an EMPTY and an ABSENT mapping (the child gets the whole payload) are refused', async () => {
    await expectRefused(await invoker('carol', {}), 'EVSECRET-EMPTY');
    await expectRefused(await invoker('carol', undefined), 'EVSECRET-ABSENT');
  });

  // leak (2): a PLAIN event invoker (no fanOut) saw no check at all
  test.each([
    ['payload.row.<hidden>', { s: '$.payload.row.secret' }],
    ['the whole payload.row', { s: '$.payload.row' }],
    ['an empty mapping', {}],
  ])('carol, PLAIN event invoker: %s is refused', async (_name, mapping) => {
    await expectRefused(await plainInvoker('carol', mapping), 'EVSECRET-PLAIN');
  });

  // leak (3): a column hidden at ROLE level (no state lock): the old check only saw state locks
  test('carol: a ROLE-hidden column of the emitting row (priv) is refused, fan-out and plain', async () => {
    await expectRefused(await invoker('carol', { p: '$.payload.event.row.priv' }), 'PRIV-FAN');
    await expectRefused(await plainInvoker('carol', { p: '$.payload.row.priv' }), 'PRIV-PLAIN');
  });

  // leak (4): fromEvent.filterRowsBy turns the emitting row's hidden cell into an equality filter over the readable fan-out table: an ORACLE on its value
  test('carol: fromEvent.filterRowsBy over a hidden cell of the emitting row is refused; over a readable one it is allowed', async () => {
    await expectRefused(await invoker('carol', { c: '$.payload.event.row.code' }, { fromEvent: { filterRowsBy: { name: 'row.secret' } } }), 'EVSECRET-ORACLE');
    const ok = await invoker('carol', { c: '$.payload.event.row.code' }, { fromEvent: { filterRowsBy: { name: 'row.code' } } });
    expect(ok.status).toBe(201);
    expect((await as('carol').delete(`/v1/invokers/${(ok.body as { id: string }).id}`)).status).toBe(204);
  });

  // the emitter-enabled gate: ev.off is emitted only by a DISABLED emitter (its table has a role-hidden column): no table counts, so an empty mapping is saved
  test('carol: an event type whose only emitter is disabled has no emitting table, so an empty mapping saves', async () => {
    const r = await plainInvoker('carol', {}, 'ev.off');
    expect(r.status).toBe(201);
    expect((await as('carol').delete(`/v1/invokers/${(r.body as { id: string }).id}`)).status).toBe(204);
  });

  test('carol: a DISABLED invoker is not checked, and enabling a stored leaking one is refused', async () => {
    const off = await as('carol').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', enabled: false, config: { eventType: EVENT }, inputMapping: { s: '$.payload.row.secret' } });
    expect(off.status).toBe(201);
    const on = await as('carol').patch(`/v1/invokers/${(off.body as { id: string }).id}`).send({ enabled: true });
    expect(on.status).toBe(422);
    expect(JSON.stringify(on.body)).toContain(LEAK_MSG);
    expect((await as('carol').delete(`/v1/invokers/${(off.body as { id: string }).id}`)).status).toBe(204);
  });

  // round 3: a READ is detected, not a spelling: any way into an OBJECT cell (loc) or a LIST cell (tags) of the emitting row counts
  test.each([
    ['a location sub-path ($.)', '$.payload.row.loc.lat'],
    ['a location sub-path (token)', '{{payload.row.loc.lat}}'],
    ['a list index', '$.payload.row.tags.0'],
    ['a negative list index', '$.payload.row.tags.-1'],
    ['a list index (token)', 'x {{payload.row.tags.0}}'],
  ])('carol, PLAIN: %s of a hidden object/list cell is refused', async (_name, mapping) => {
    await expectRefused(await plainInvoker('carol', { s: mapping }), 'EVSECRET-SUB');
  });
  test.each([
    ['a location sub-path', '$.payload.event.row.loc.lat'],
    ['a location sub-path (token)', '{{payload.event.row.loc.lat}}'],
    ['a list index', '$.payload.event.row.tags.0'],
    ['a negative list index', '$.payload.event.row.tags.-1'],
  ])('carol, fan-out: %s of a hidden object/list cell is refused', async (_name, mapping) => {
    await expectRefused(await invoker('carol', { s: mapping }), 'EVSECRET-SUBF');
  });
  test('carol: filterRowsBy over a sub-path of a hidden location (row.loc.lat) is refused', async () => {
    await expectRefused(await invoker('carol', { c: '$.payload.event.row.code' }, { fromEvent: { filterRowsBy: { name: 'row.loc.lat' } } }), 'EVSECRET-LOCF');
  });

  // round 3: an enabled emitter's REAL payloadMapping ({sec: '$.row.msecret'}) publishes the hidden cell under another key
  test('carol: a MAPPED emitter publishes the hidden cell as `sec`; reading payload.sec (plain, fan-out, empty mapping) is refused', async () => {
    await expectRefused(await plainInvoker('carol', { s: '$.payload.sec' }, 'ev.map'), 'EVSECRET-MAP');
    await expectRefused(await plainInvoker('carol', { s: 'v={{payload.sec}}' }, 'ev.map'), 'EVSECRET-MAP2');
    await expectRefused(await plainInvoker('carol', {}, 'ev.map'), 'EVSECRET-MAP3');
  });

  // round 4 (the blocker): an UNBOUND workflow's empty-mapping emitter publishes its run context, which holds whatever started the run (the whole trigger row, hidden cells included)
  test('carol: an event of an UNBOUND workflow (empty mapping): any read of the context (a row key, anything, the whole payload, fan-out too) is refused; alice (owner) may', async () => {
    expect(w5).toBeDefined();
    await expectRefused(await plainInvoker('carol', { s: '$.payload.row.secret' }, 'ev.ctx'), 'EVSECRET-CTX1');
    await expectRefused(await plainInvoker('carol', { s: '$.payload.anything' }, 'ev.ctx'), 'EVSECRET-CTX2');
    await expectRefused(await plainInvoker('carol', {}, 'ev.ctx'), 'EVSECRET-CTX3');
    await expectRefused(await plainInvoker('carol', undefined, 'ev.ctx'), 'EVSECRET-CTX4');
    await expectRefused(await invoker('carol', { s: '$.payload.event.row.secret' }, {}, 'ev.ctx'), 'EVSECRET-CTX5');
    // positive control: alice (owner) saves it, a row is created (alice's row_created invoker starts ev_w5, whose emitter raises ev.ctx) and the child holds the hidden trigger row
    const ok = await plainInvoker('alice', {}, 'ev.ctx');
    expect(ok.status).toBe(201);
    await emitRow('CTXCODE-1', 'CTXSECRET-1', 'CTXPRIV-1');
    expect(await runsHolding('CTXPRIV-1')).toBeGreaterThan(0); // the role-hidden cell of the trigger row reached the child through the unbound context: the hole carol is refused
    expect((await as('alice').delete(`/v1/invokers/${(ok.body as { id: string }).id}`)).status).toBe(204);
  });

  // round 5: two emitting tables of ONE type: the hidden column is only on the SECOND (a first-table-only check passes it)
  test('carol: ev.two has two emitting tables; the hidden cell only on the second is refused, and so is a MASKED cell of the first', async () => {
    await expectRefused(await plainInvoker('carol', { s: '$.payload.row.msecret' }, 'ev.two'), 'EVSECRET-TWO');
    await expectRefused(await plainInvoker('carol', { s: '$.payload.row.m' }, 'ev.two'), 'EVSECRET-MASKED');
    const ok = await plainInvoker('carol', { s: '$.payload.row.a' }, 'ev.two'); // a readable column of the first table, nothing of the second read
    expect(ok.status).toBe(201);
    expect((await as('carol').delete(`/v1/invokers/${(ok.body as { id: string }).id}`)).status).toBe(204);
  });

  // round 5: an emitter with target `invoker` feeds ONE invoker directly (no event type): X by its id, Y by its UPPER-CASE id
  test('carol: an event invoker fed directly by an `invoker`-target emitter (lower- and UPPER-case id) may not read the hidden cell of that emitter\'s row', async () => {
    for (const id of [directX, directY]) {
      const r = await as('carol').patch(`/v1/invokers/${id}`).send({ inputMapping: { s: '$.payload.row.msecret' } });
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).toContain(LEAK_MSG);
      const fine = await as('carol').patch(`/v1/invokers/${id}`).send({ inputMapping: { c: 'fixed' } });
      expect(fine.status).toBe(200);
    }
  });
  test('carol: a BOUND workflow whose emitter reads the run context: payload.f (a context value) is refused', async () => {
    await expectRefused(await plainInvoker('carol', { s: '$.payload.f' }, 'ev.ctx2'), 'EVSECRET-CTX6');
  });

  // round 3: the other READERS of the payload
  test('carol: a hidden cell mapped ONLY in config.input / ONLY in keyTemplate / ONLY in a signal correlationPath is refused', async () => {
    const only = async (body: Record<string, unknown>): Promise<void> => {
      await expectRefused(await as('carol').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', ...body }), 'EVSECRET-READER');
    };
    // inputMapping readable, config.input holds the leak (a create_row_and_start input)
    await only({ mode: 'start', config: { eventType: EVENT, input: { s: '$.payload.row.secret' } }, inputMapping: { c: '$.payload.row.code' } });
    // inputMapping readable, only the fan-out key template names the hidden cell
    await only({ mode: 'start', config: { eventType: EVENT, fanOut: { tableId: fanTable, keyTemplate: 'ev-{{rowId}}-{{event.row.secret}}-{{eventId}}' } }, inputMapping: { c: '$.payload.event.row.code' } });
    // a signal invoker: the correlation value (the hidden cell) would land in the dead job's error text
    await only({ mode: 'signal', signalTransitionKey: 'finish', config: { eventType: EVENT, correlationPath: 'row.secret' }, inputMapping: { c: '$.payload.row.code' } });
    await only({ mode: 'signal', signalTransitionKey: 'finish', config: { eventType: EVENT, correlationPath: '$.payload.row.loc.lat' }, inputMapping: { c: '$.payload.row.code' } });
  });

  test('alice (manager) may map it (managers are exempt, wb#934); her child run holds the value by design', async () => {
    const r = await invoker('alice', { s: '$.payload.event.row.secret', p: '$.payload.event.row.priv' });
    expect(r.status).toBe(201);
    await emitRow('EVCODE-4001', 'EVSECRET-4002', 'EVPRIV-4003');
    expect(await runsHolding('EVSECRET-4002')).toBeGreaterThan(0);
    expect(await runsHolding('EVPRIV-4003')).toBeGreaterThan(0);
  });
});
