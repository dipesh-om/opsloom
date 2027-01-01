// The slot deadlock (ENG-DEADLOCK-LOCK-TARGETS). Two commits race for one slot on one car:
//   A "assign": updates the car (its target is a link of its own row, so it is locked up front), then creates a slot row (a unique `slot_day`);
//   B "exchange": creates the same slot row first, then fires `reserve` on it, whose step updates the car (reached through the slot row's `car`
//   link, which the plan cannot name: the slot does not exist yet), so the car was locked late, after B's slot insert.
// A holds the car and waits on B's slot_day entry; B holds that entry and waits on the car: a deadlock, which the commit path hides by retrying
// the loser once (a retry that then loses on slot_day anyway). With the car in the sorted lock call, B waits for the car BEFORE it inserts, so
// there is nothing to cycle on: no deadlock and no retry (each commit has one attempt), A commits and B is refused on slot_day.
import type { CommitEffect, RunDTO } from '@wb/types';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, colReq, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const eff = (e: CommitEffect): CommitEffect => e;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('[engine] a fired step on a row the commit creates locks its targets up front', () => {
  jest.setTimeout(120_000);
  const hooks: PipelineHooks = {};
  // commit attempts per run (afterPlan runs once per attempt): 2 means the commit was retried (a deadlock victim, or a changed row)
  const attempts = new Map<string, number>();
  let t: TestApp;
  let ws: string;
  let cars: string;
  let exchanges: string;
  let assigns: string;
  let exchangeStatus: string;
  let assignStatus: string;
  let n = 0;

  const statusColOf = async (table: string): Promise<string> => ((await as('alice').get(`/v1/tables/${table}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  const newRun = async (table: string, status: string, car: string): Promise<string> => {
    const made = (await as('alice').post(`/v1/tables/${table}/rows`).send({ values: { code: `R-${++n}`, car } })).body as { id: string };
    const run = await as('alice').post(`/v1/tables/${table}/rows/${made.id}/runs/${status}`).send({ input: {} });
    expect(run.status).toBe(201);
    return (run.body as RunDTO).id;
  };

  beforeAll(async () => {
    hooks.afterPlan = async (p) => void attempts.set(p.run.id, (attempts.get(p.run.id) ?? 0) + 1);
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', {})).id;
    cars = (await makeTable(ws, 'alice', 'cars', [colReq('text', { key: 'code' }), colReq('text', { key: 'tag' })])).id;
    const slots = (await makeTable(ws, 'alice', 'slots', [colReq('text', { key: 'code' }), colReq('link', { key: 'car', linkTableId: cars }), colReq('text', { key: 'slot_day', unique: true })])).id;
    exchanges = (await makeTable(ws, 'alice', 'exchanges', [colReq('text', { key: 'code' }), colReq('link', { key: 'car', linkTableId: cars })])).id;
    assigns = (await makeTable(ws, 'alice', 'assigns', [colReq('text', { key: 'code' }), colReq('link', { key: 'car', linkTableId: cars })])).id;
    // the slot's own workflow starts on creation; its system-only step `reserve` marks the car (the car is the slot's `car` link)
    await makeWorkflow(ws, 'alice', {
      key: 'slot_wf',
      states: [st('open', 'initial'), st('reserved', 'final')],
      transitions: [
        {
          key: 'reserve',
          name: 'Reserve',
          fromStateKey: 'open',
          toStateKey: 'reserved',
          systemOnly: true,
          commitEffects: [eff({ key: 'mark', kind: 'update_row', table: cars, target: { linkColumn: 'car' }, values: { tag: 'reserved' } })],
        },
      ],
      binding: { tableId: slots, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create' },
    });
    const slotValues = { code: 'S', car: '{{row.car.id}}', slot_day: 'D1' };
    await makeWorkflow(ws, 'alice', {
      key: 'exchange_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [
        {
          key: 'approve',
          name: 'Approve',
          fromStateKey: 'start',
          toStateKey: 'done',
          commitEffects: [
            eff({ key: 'succ', kind: 'create_row', table: slots, values: slotValues }),
            eff({ key: 'reserve_it', kind: 'fire_transition', table: slots, target: { effect: 'succ' }, transitionKey: 'reserve' }),
          ],
        },
      ],
      binding: { tableId: exchanges, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    await makeWorkflow(ws, 'alice', {
      key: 'assign_wf',
      states: [st('start', 'initial'), st('done', 'final')],
      transitions: [
        {
          key: 'assign',
          name: 'Assign',
          fromStateKey: 'start',
          toStateKey: 'done',
          commitEffects: [
            eff({ key: 'car', kind: 'update_row', table: cars, target: { linkColumn: 'car' }, values: { tag: 'assigned' } }),
            eff({ key: 'slot', kind: 'create_row', table: slots, values: slotValues }),
          ],
        },
      ],
      binding: { tableId: assigns, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    exchangeStatus = await statusColOf(exchanges);
    assignStatus = await statusColOf(assigns);
  });

  afterEach(() => {
    hooks.afterLock = undefined;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('the assign holds the car while the exchange is on its way: no deadlock, no retry; one commits, the other is refused on slot_day', async () => {
    const car = ((await as('alice').post(`/v1/tables/${cars}/rows`).send({ values: { code: 'C1' } })).body as { id: string }).id;
    const [assignRun, exchangeRun] = [await newRun(assigns, assignStatus, car), await newRun(exchanges, exchangeStatus, car)];
    // the assign takes its locks (the car among them) and keeps them for 1.5 s, long enough for the exchange to insert its slot row (old order) or to queue for the car (new order)
    let inside!: () => void;
    const assignHolds = new Promise<void>((r) => (inside = r));
    let calls = 0;
    hooks.afterLock = async (p) => {
      if (p.run.id !== assignRun || ++calls > 1) return;
      inside();
      await sleep(1_500);
    };
    const assign = as('alice').post(`/v1/runs/${assignRun}/transitions/assign`).send({ input: {} });
    const assignDone = assign.then((r) => r);
    await assignHolds;
    await sleep(300);
    const exchange = await as('alice').post(`/v1/runs/${exchangeRun}/transitions/approve`).send({ input: {} });
    const a = await assignDone;
    const bodies = { assign: { status: a.status, body: a.body }, exchange: { status: exchange.status, body: exchange.body } };
    // never the deadlock's answer, and each commit made one attempt (the old order: the victim was retried, attempts 2)
    expect(JSON.stringify(bodies)).not.toContain('lock_contention');
    expect({ assign: attempts.get(assignRun), exchange: attempts.get(exchangeRun) }).toEqual({ assign: 1, exchange: 1 });
    // the assign got there first (it held the car): it commits, the exchange loses on the unique slot_day
    expect(a.status).toBe(200);
    expect(exchange.status).toBe(409);
    expect(exchange.body).toMatchObject({ code: 'duplicate_key' });
  });
});
