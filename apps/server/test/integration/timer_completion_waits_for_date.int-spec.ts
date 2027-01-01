// A completion that waits for a date: the run sits in `active`, a recheck timer fires a self-loop on it, and the automatic
// `finish` completes it only once the row's end date is not after `now`. Before the date the recheck leaves the run where it is
// (and schedules the next recheck); after it the same recheck completes it. engine_timers covers a timer moving a run and
// transition_automatic covers automatic transitions after a user move; the two together, with a date guard, were only covered by
// a demo-seed request spec.
import type { NamedCheck, RunDTO, StateTimerInput } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const over: NamedCheck = { key: 'over', label: 'over', rule: { '<=': [{ var: 'row.ends_on' }, { var: 'now' }] } as NamedCheck['rule'], message: 'The end date has not come', severity: 'block' };
const recheck: StateTimerInput = { key: 'daily', stateKey: 'active', afterMinutes: 1440, businessHours: false, action: 'fire_transition', transitionKey: 'recheck', roles: [] };

describe('[engine] a completion that waits for a date (recheck timer + automatic transition)', () => {
  let t: TestApp;
  let ws: string;
  let spans: string;
  let statusCol: string;

  const makeSpan = async (endsOn: string): Promise<{ row: string; run: string }> => {
    const r = await as('alice').post(`/v1/tables/${spans}/rows`).send({ values: { code: `s-${Math.random().toString(36).slice(2, 8)}`, ends_on: endsOn } });
    expect(r.status).toBe(201);
    const run = await as('alice').post(`/v1/tables/${spans}/rows/${(r.body as { id: string }).id}/runs/${statusCol}`).send({ input: {} });
    expect(run.status).toBe(201);
    return { row: (r.body as { id: string }).id, run: (run.body as RunDTO).id };
  };
  /** The row's version now: a run start and every move write the status cell, so an earlier version is stale. */
  const versionOf = async (row: string): Promise<number> => ((await as('alice').get(`/v1/tables/${spans}/rows/${row}`).expect(200)).body as { row: { version: number } }).row.version;
  const stateOf = async (run: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [run]))[0].key;
  const timerRows = (run: string) => adminSql<{ status: string }>(`select status from run_timers where run_id = $1 order by created_at, id`, [run]);
  const timerMoves = async (run: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) n from run_history where run_id = $1 and kind = 'timer'`, [run]))[0].n);
  const recheckNow = async (run: string): Promise<void> => {
    await adminSql(`update run_timers set due_at = now() - interval '1 minute' where run_id = $1 and status = 'pending'`, [run]);
    expect((await adminSql<{ n: number }>(`select private.enqueue_due_timers() n`))[0].n).toBe(1);
    await drainQueue('wb_jobs');
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    spans = (await makeTable(ws, 'alice', 'tcw_spans', [colReq('text', { key: 'code', unique: true }), colReq('date', { key: 'ends_on' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: 'tcw_wf',
      states: [st('active', 'initial'), st('done', 'final')],
      transitions: [
        { key: 'recheck', name: 'Recheck', fromStateKey: 'active', toStateKey: 'active' },
        { key: 'finish', name: 'Finish', fromStateKey: 'active', toStateKey: 'done', isAutomatic: true, checks: [over] },
      ],
      timers: [recheck],
      binding: { tableId: spans, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusCol = ((await as('alice').get(`/v1/tables/${spans}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('before the date the recheck leaves the run active and schedules the next one; once the date has passed the recheck completes it', async () => {
    const { row, run } = await makeSpan('2099-01-01');

    await recheckNow(run);
    expect(await stateOf(run)).toBe('active');
    expect(await timerMoves(run)).toBe(1); // the recheck did run
    expect((await timerRows(run)).map((x) => x.status)).toEqual(['fired', 'pending']); // and the next one is waiting

    const moved = await as('alice').patch(`/v1/tables/${spans}/rows/${row}`).send({ values: { ends_on: '2000-01-01' }, expectedVersion: await versionOf(row) });
    expect(moved.status).toBe(200); // the date has come (a past date stands in for time passing)

    await recheckNow(run);
    expect(await stateOf(run)).toBe('done');
    expect(await timerMoves(run)).toBe(2);
    expect((await timerRows(run)).map((x) => x.status)).not.toContain('pending'); // nothing is left waiting on a finished run
  });

  test('a row whose date is already past completes at the start, without waiting for the recheck', async () => {
    const { run } = await makeSpan('2000-01-01');
    expect(await stateOf(run)).toBe('done'); // the start runs the automatic transitions of the first state
    expect(await timerMoves(run)).toBe(0);
    expect((await timerRows(run)).map((x) => x.status)).not.toContain('pending');
  });
});
