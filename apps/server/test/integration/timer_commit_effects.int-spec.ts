// A state timer fires a transition and that transition runs its commit effects: the run moves AND a column of a linked row is set.
// engine_timers covers the timer (a due fire_transition moves the run) and transition_effects covers the effects (an update_row
// through a link column) but not the two together: the timer job fires through its own path, with no user and no request.
import type { CommitEffect, RunDTO, StateTimerInput } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const timer: StateTimerInput = { key: 't1', stateKey: 'waiting', afterMinutes: 60, businessHours: false, action: 'fire_transition', transitionKey: 'expire', roles: [] };
const clear: CommitEffect = { key: 'clear', kind: 'update_row', table: '', target: { linkColumn: 'unit' }, values: { flag: 'cleared' } };

describe('[engine] a timer-fired transition runs its commit effects', () => {
  let t: TestApp;
  let ws: string;
  let units: string;
  let items: string;
  let statusCol: string;

  const makeItem = async (unit: string): Promise<{ row: string; run: string }> => {
    const r = await as('alice').post(`/v1/tables/${items}/rows`).send({ values: { code: `i-${Math.random().toString(36).slice(2, 8)}`, unit } });
    expect(r.status).toBe(201);
    const row = (r.body as { id: string }).id;
    const run = await as('alice').post(`/v1/tables/${items}/rows/${row}/runs/${statusCol}`).send({ input: {} });
    expect(run.status).toBe(201);
    return { row, run: (run.body as RunDTO).id };
  };
  const makeUnit = async (): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${units}/rows`).send({ values: { name: 'u', flag: 'open' } });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };
  const flagOf = async (unit: string): Promise<unknown> => ((await as('alice').get(`/v1/tables/${units}/rows/${unit}`)).body as { row: { values: Record<string, unknown> } }).row.values.flag;
  const stateOf = async (run: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [run]))[0].key;
  const fireDueTimers = async (run: string): Promise<void> => {
    await adminSql(`update run_timers set due_at = now() - interval '1 minute' where run_id = $1 and status = 'pending'`, [run]);
    expect((await adminSql<{ n: number }>(`select private.enqueue_due_timers() n`))[0].n).toBeGreaterThanOrEqual(1);
    await drainQueue('wb_jobs');
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    units = (await makeTable(ws, 'alice', 'tfx_units', [colReq('text', { key: 'name' }), colReq('text', { key: 'flag' })])).id;
    items = (await makeTable(ws, 'alice', 'tfx_items', [colReq('text', { key: 'code', unique: true }), colReq('link', { key: 'unit', linkTableId: units })])).id;
    await makeWorkflow(ws, 'alice', {
      key: 'tfx_wf',
      states: [st('waiting', 'initial'), st('expired', 'final')],
      transitions: [{ key: 'expire', name: 'Expire', fromStateKey: 'waiting', toStateKey: 'expired', commitEffects: [{ ...clear, table: units }] }],
      timers: [timer],
      binding: { tableId: items, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusCol = ((await as('alice').get(`/v1/tables/${items}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the due timer moves the run and the effect sets the linked row; before it is due nothing changes', async () => {
    const unit = await makeUnit();
    const { run } = await makeItem(unit);
    expect(await stateOf(run)).toBe('waiting');
    expect(await flagOf(unit)).toBe('open');

    await fireDueTimers(run);

    expect(await stateOf(run)).toBe('expired');
    expect(await flagOf(unit)).toBe('cleared'); // the effect ran in the timer's own transaction
    const steps = (await adminSql<{ steps: { key?: string; status: string }[] }>(`select steps from run_history where run_id = $1 and kind = 'timer'`, [run]))[0]?.steps ?? [];
    expect(steps.filter((s) => s.key === 'effect:clear').map((s) => s.status)).toEqual(['passed']);
  });

  test('two runs, two linked rows: the due timer sets its own row only; the other run is not due and its row stays', async () => {
    const [u1, u2] = [await makeUnit(), await makeUnit()];
    const a = await makeItem(u1);
    const b = await makeItem(u2);
    await fireDueTimers(a.run); // only a's timer is made due
    expect([await flagOf(u1), await flagOf(u2)]).toEqual(['cleared', 'open']);
    expect([await stateOf(a.run), await stateOf(b.run)]).toEqual(['expired', 'waiting']);
  });
});
