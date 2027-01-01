// A fan-out invoker (event / schedule / row kinds with config.fanOut) reads the rows of config.fanOut.tableId as the system and puts the columns its mapping names into
// each run's input and context, which everyone who may view the run reads. A designer without manage on that table may not name a column a workflow state hides: 422.
// A manager may (design decision of wb#934); readable columns are fine; a disabled invoker is not checked.
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { createTestApp, type TestApp } from '../support/app';
import { as } from '../support/http';
import { adminSql } from '../support/db';
import { drainQueue } from '../support/jobs';
import { DbService } from '../../src/db/db.service';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] a fan-out invoker does not copy a state-hidden column for a designer without manage', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let w1: string;
  let w2: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'fo_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' }), colReq('text', { key: 'tag' })]);
    tableId = T.id;
    w1 = (
      await makeWorkflow(ws, 'alice', {
        key: 'fo_w1',
        states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
        transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
        binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
      })
    ).workflowId;
    w2 = (await makeWorkflow(ws, 'alice', { key: 'fo_w2', states: [st('start', 'initial'), st('done', 'final')], transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }] })).workflowId;
    await setGrant(ws, tableId, 'member', ['view', 'edit']);
    for (const k of ['code', 'secret', 'tag']) await setColumnLevel(ws, tableId, k, 'member', 'edit');
    const secretId = T.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${w1}/state-locks`).send([{ stateKey: 'review', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${w2}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const fanOut = (suffix: string) => ({ tableId, keyTemplate: `r-{{rowId}}-${suffix}` });
  const event = (user: 'alice' | 'carol', m: Record<string, unknown>) =>
    as(user).post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', config: { eventType: 'fo.done', fanOut: fanOut('{{eventId}}') }, inputMapping: m });
  const schedule = (user: 'alice' | 'carol', m: Record<string, unknown>) =>
    as(user).post(`/v1/workflows/${w2}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *', fanOut: fanOut('{{date}}') }, inputMapping: m });

  beforeAll(async () => {
    // the event type the event invoker names
    // payloadSchema is required by the route; without it the POST is a 422 and 'fo.done' never exists, which
    // made every invoker below fail with 'Unknown event type' instead of reaching the check under test
    const made = await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'fo.done', name: 'fo done', payloadSchema: null });
    expect(made.status).toBe(201);
  });

  // a refusal must be THE leak refusal (not 'Unknown event type' or any other 422)
  const leak = (r: { status: number; body: unknown }) => {
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('which a workflow state hides from members');
  };

  test('carol: an event fan-out and a schedule fan-out mapping the hidden column are refused, saying why', async () => {
    for (const r of [await event('carol', { s: '$.payload.row.secret' }), await schedule('carol', { s: '$.payload.row.secret' })]) {
      leak(r);
    }
  });

  test('carol: a readable column is saved; alice (manager) may map the hidden one', async () => {
    expect((await event('carol', { c: '$.payload.row.code' })).status).toBe(201);
    expect((await event('alice', { s: '$.payload.row.secret' })).status).toBe(201);
  });

  test('carol: a row_updated invoker on ANOTHER table fanning out over this one is refused', async () => {
    const other = await makeTable(ws, 'alice', 'fo_other', [colReq('text', { key: 'n' })]);
    await setGrant(ws, other.id, 'member', ['view', 'edit']);
    const r = await as('carol').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId: other.id, config: { fanOut: fanOut('{{eventId}}') }, inputMapping: { s: '$.payload.row.secret' } });
    leak(r);
  });

  test('carol: a disabled invoker is saved; enabling it is refused', async () => {
    const made = await as('carol').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', enabled: false, config: { eventType: 'fo.done', fanOut: fanOut('{{eventId}}') }, inputMapping: { s: '$.payload.row.secret' } });
    expect(made.status).toBe(201);
    const enable = await (as('carol').patch(`/v1/invokers/${(made.body as { id: string }).id}`).send({ enabled: true }));
    leak(enable);
  });

  test('carol: a keyTemplate naming the hidden column is refused', async () => {
    const r = await as('carol').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', config: { eventType: 'fo.done', fanOut: { tableId, keyTemplate: 'r-{{rowId}}-{{row.secret}}-{{eventId}}' } }, inputMapping: {} });
    leak(r);
  });

  test('a stored leaky enabled invoker (made by alice, a manager): carol cannot touch ANY field; disabling and deleting stay open', async () => {
    const made = await as('alice').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *', fanOut: fanOut('{{date}}') }, inputMapping: { s: '$.payload.row.secret' } });
    expect(made.status).toBe(201);
    const url = `/v1/invokers/${(made.body as { id: string }).id}`;
    // only a safe field, only enabled:true, a cron change: the MERGED invoker is checked again
    leak(await as('carol').patch(url).send({ mode: 'start' }));
    leak(await as('carol').patch(url).send({ enabled: true }));
    leak(await as('carol').patch(url).send({ config: { cron: '0 10 * * *', fanOut: fanOut('{{date}}') } }));
    // disabling is allowed, enabling it again is not, and she may delete it
    expect((await as('carol').patch(url).send({ enabled: false })).status).toBe(200);
    leak(await as('carol').patch(url).send({ enabled: true }));
    expect((await as('carol').delete(url)).status).toBe(204);
  });

  test('carol: a filter (fanOut.filters, fromEvent.filterRowsBy, the ready gate) on the hidden column is refused; alice may; a readable one is saved', async () => {
    const body = (fo: Record<string, unknown>) => ({ kind: 'event', mode: 'start', config: { eventType: 'fo.done', fanOut: { tableId, keyTemplate: 'r-{{rowId}}-{{eventId}}', ...fo } }, inputMapping: {} });
    const post = (user: 'alice' | 'carol', fo: Record<string, unknown>) => as(user).post(`/v1/workflows/${w2}/invokers`).send(body(fo));
    const f = [{ column: 'secret', op: 'eq', value: 'x' }];
    for (const fo of [{ filters: f }, { fromEvent: { filterRowsBy: { secret: 'k' } } }, { ready: { tableId, filters: f, minRows: 1, waitHours: 1 } }]) {
      leak(await post('carol', fo));
    }
    expect((await post('alice', { filters: f })).status).toBe(201);
    expect((await post('carol', { filters: [{ column: 'code', op: 'eq', value: 'a' }] })).status).toBe(201);
  });

  test('carol: a nested filter group naming the hidden column is refused; a disabled invoker filtering on it is saved and enabling it is refused', async () => {
    const mk = (fo: Record<string, unknown>, enabled = true) => as('carol').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', enabled, config: { eventType: 'fo.done', fanOut: { tableId, keyTemplate: 'r-{{rowId}}-{{eventId}}', ...fo } }, inputMapping: {} });
    const nested = [{ any: [{ column: 'code', op: 'eq', value: 'a' }, { column: 'secret', op: 'eq', value: 'x' }] }];
    leak(await mk({ filters: nested }));
    const made = await mk({ filters: [{ column: 'secret', op: 'eq', value: 'x' }] }, false);
    expect(made.status).toBe(201);
    leak(await as('carol').patch(`/v1/invokers/${(made.body as { id: string }).id}`).send({ enabled: true }));
  });

  // KEEP LAST: it adds a lock on `code` that the cases above must not see. Runtime: a lock added AFTER the save is honoured by the runner for an invoker a manager did not save.
  test('runtime: a lock added AFTER the save keeps the column out of the runs and kills a hidden filter; a manager\'s invoker still copies it; each case has a positive control', async () => {
    const CODEV = 'FOCODE-9141';
    const SECRETV = 'FOSECRET-9142';
    const mkInv = async (user: 'alice' | 'carol', fo: Record<string, unknown>, inputMapping: Record<string, unknown>) => {
      const r = await as(user).post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', config: { eventType: 'fo.done', fanOut: { tableId, keyTemplate: 'r-{{rowId}}-{{eventId}}', ...fo } }, inputMapping });
      expect(r.status).toBe(201); // saved while the columns are still readable
      return (r.body as { id: string }).id;
    };
    // all saved BEFORE the lock: carol's (no manage, so no copyHidden flag) and alice's own (manager, flag set)
    const mine = await mkInv('carol', {}, { c: '$.payload.row.code' });
    const mineAlice = await mkInv('alice', {}, { s: '$.payload.row.secret' });
    const visibleFilter = await mkInv('carol', { filters: [{ column: 'tag', op: 'eq', value: 't1' }] }, { t: '$.payload.row.tag' });
    const hiddenFilter = await mkInv('carol', { filters: [{ column: 'code', op: 'eq', value: CODEV }] }, { t: '$.payload.row.tag' });
    const run = await as('alice').post(`/v1/workflows/${w1}/runs`).send({ input: {}, createRow: { code: CODEV, secret: SECRETV, tag: 't1' } });
    expect(run.status).toBe(201);
    expect((await as('alice').post(`/v1/runs/${(run.body as { id: string }).id}/transitions/submit`).send({ input: {} })).status).toBe(200);
    const cols = (await as('alice').get(`/v1/tables/${tableId}`)).body.columns as { key: string; id: string }[];
    const idOf = (k: string) => cols.find((c) => c.key === k)!.id;
    expect((await as('alice').put(`/v1/workflows/${w1}/state-locks`).send([{ stateKey: 'review', columnId: idOf('secret'), level: 'hidden' }, { stateKey: 'review', columnId: idOf('code'), level: 'hidden' }])).status).toBe(200);

    let n = 0;
    const fire = async (invokerId: string) => {
      const eventId = `0190a5f2-0000-7000-8000-00000000${String(9150 + n++).padStart(4, '0')}`;
      await t.app.get(DbService).withWorker(ws, 'fanout-runtime-test', async (tx) => {
        await t.app.get(EngineJobsService).queue(tx, { workspaceId: ws, kind: 'invoke', idempotencyKey: `${eventId}:${invokerId}`, payload: { invokerId, payload: { hubId: 'h' }, eventId }, rootRunId: null, depth: 1 });
      });
      await drainQueue('wb_jobs', { maxRounds: 100 });
      return eventId;
    };
    const runs = async () => Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workflow_id = $1`, [w2]))[0]!.n);
    const ctxHas = async (needle: string) => Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workflow_id = $1 and context::text like $2`, [w2, `%${needle}%`]))[0]!.n);

    // POSITIVE CONTROL: a visible filter still starts a run, so a missing run below means the filter was killed, not that nothing runs
    let before = await runs();
    await fire(visibleFilter);
    expect(await runs()).toBeGreaterThan(before);
    // carol's invoker mapping the (now hidden) column: it DOES run (positive control), and the value is not in what it started
    before = await runs();
    await fire(mine);
    expect(await runs()).toBeGreaterThan(before);
    expect(await ctxHas(CODEV)).toBe(0);
    expect(await ctxHas(SECRETV)).toBe(0);
    // alice's own invoker (manager, copyHidden) still copies the hidden cell, by design
    await fire(mineAlice);
    expect(await ctxHas(SECRETV)).toBeGreaterThan(0);
    // a filter on a column hidden AT RUN TIME, saved by a non-manager: the job dead-letters with the code, and nothing starts
    before = await runs();
    const ev = await fire(hiddenFilter);
    expect(await runs()).toBe(before);
    const dead = await adminSql<{ last_error: string }>(`select last_error from public.jobs where idempotency_key like $1 and status = 'dead'`, [`${ev}:${hiddenFilter}%`]);
    expect(dead.length).toBeGreaterThanOrEqual(1);
    expect(dead[0]!.last_error).toContain('[fanout_hidden_filter]');
  });
});
