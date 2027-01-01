// A commit that loses a lock race (deadlock victim, 40P01) is run once more: the transaction rolled back whole, so the retry writes the effect
// once; a second loss is the caller's, the retryable 409 `conflict` / `lock_contention` (no loop). The hook runs inside the commit transaction
// right after the locks, so what it throws is what Postgres would have thrown there.
import type { CommitEffect, RunDTO } from '@wb/types';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const eff = (e: CommitEffect): CommitEffect => e;
const deadlockVictim = (): Error => Object.assign(new Error('deadlock detected'), { code: '40P01', severity: 'ERROR' });

describe('[engine] commit retry on lock_contention', () => {
  const hooks: PipelineHooks = {};
  let t: TestApp;
  let ws: string;
  let notes: string;
  let tasks: string;
  let statusCol: string;

  const noteCount = async (): Promise<number> => {
    const [meta] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [notes]);
    return Number((await adminSql<{ n: string }>(`select count(*) as n from ${dataSchemaOf(ws)}."${meta.physical_name}"`))[0].n);
  };
  const stateOf = async (runId: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const moves = async (runId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from run_history where run_id = $1 and transition_key = 'go'`, [runId]))[0].n);
  const newRun = async (code: string): Promise<string> => {
    const made = (await as('alice').post(`/v1/tables/${tasks}/rows`).send({ values: { code } })).body as { id: string };
    const run = await as('alice').post(`/v1/tables/${tasks}/rows/${made.id}/runs/${statusCol}`).send({ input: {} });
    expect(run.status).toBe(201);
    return (run.body as RunDTO).id;
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', {})).id;
    notes = (await makeTable(ws, 'alice', 'notes', [colReq('text', { key: 'src' })])).id;
    tasks = (await makeTable(ws, 'alice', 'tasks', [colReq('text', { key: 'code' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: 'retry_wf',
      states: [st('start', 'initial'), st('ready', 'final')],
      transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'ready', commitEffects: [eff({ key: 'n', kind: 'create_row', table: notes, values: { src: 'once' } })] }],
      binding: { tableId: tasks, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusCol = ((await as('alice').get(`/v1/tables/${tasks}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });

  afterEach(() => {
    hooks.afterLock = undefined;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t.close();
  });

  test('the deadlock victim is retried once: the move commits, and its create_row effect ran once (the first attempt rolled back)', async () => {
    const run = await newRun('t1');
    const before = await noteCount();
    let calls = 0;
    hooks.afterLock = async () => {
      calls++;
      if (calls === 1) throw deadlockVictim();
    };
    const r = await as('alice').post(`/v1/runs/${run}/transitions/go`).send({ input: {} });
    expect({ status: r.status, body: r.status < 300 ? null : r.body }).toMatchObject({ status: 200 });
    expect(calls).toBe(2);
    expect(await stateOf(run)).toBe('ready');
    expect(await moves(run)).toBe(1);
    expect(await noteCount()).toBe(before + 1);
  });

  test('a second loss is the retryable 409 conflict / lock_contention (two attempts, no loop), and nothing was written', async () => {
    const run = await newRun('t2');
    const before = await noteCount();
    let calls = 0;
    hooks.afterLock = async () => {
      calls++;
      throw deadlockVictim();
    };
    const r = await as('alice').post(`/v1/runs/${run}/transitions/go`).send({ input: {} });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'conflict', details: { reason: 'lock_contention', retryable: true } });
    expect(calls).toBe(2);
    expect(await stateOf(run)).toBe('start');
    expect(await moves(run)).toBe(0);
    expect(await noteCount()).toBe(before);
    // the run is still usable: with the hook gone the same fire commits
    hooks.afterLock = undefined;
    expect((await as('alice').post(`/v1/runs/${run}/transitions/go`).send({ input: {} })).status).toBe(200);
    expect(await noteCount()).toBe(before + 1);
  });
});
