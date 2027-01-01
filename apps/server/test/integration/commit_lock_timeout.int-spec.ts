// A commit that waits on a row lock another commit holds gives up after the commit's 4.5 s `lock_timeout` (55P03) and answers the retryable
// 409 `conflict` / `lock_contention` (after the one retry a fire makes), not a statement timeout; a holder that lets go inside the wait lets the
// waiter commit. Two runs on different rows both update the same `notes` row, so they contend for it. The holder is held in `afterLock`, inside
// its commit transaction, right after it took its locks.
import type { CommitEffect, RunDTO } from '@wb/types';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const eff = (e: CommitEffect): CommitEffect => e;

describe('[engine] commit lock_timeout', () => {
  jest.setTimeout(120_000);
  const hooks: PipelineHooks = {};
  let t: TestApp;
  let ws: string;
  let notes: string;
  let tasks: string;
  let statusCol: string;
  let n = 0;
  // commit attempts per run (afterPlan runs once per attempt, inside the commit transaction)
  const attempts = new Map<string, number>();

  const tagOf = async (): Promise<string | null> => {
    const [meta] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [notes]);
    return (await adminSql<{ tag: string | null }>(`select tag from ${dataSchemaOf(ws)}."${meta.physical_name}" where src = 'shared'`))[0].tag;
  };
  const stateOf = async (runId: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const newRun = async (): Promise<string> => {
    const made = (await as('alice').post(`/v1/tables/${tasks}/rows`).send({ values: { code: `T-${++n}` } })).body as { id: string };
    const run = await as('alice').post(`/v1/tables/${tasks}/rows/${made.id}/runs/${statusCol}`).send({ input: {} });
    expect(run.status).toBe(201);
    return (run.body as RunDTO).id;
  };
  const resetShared = async (): Promise<void> => {
    const [meta] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [notes]);
    await adminSql(`update ${dataSchemaOf(ws)}."${meta.physical_name}" set tag = null where src = 'shared'`);
  };
  /** Fires `go` on `holder` and returns once it holds its locks (inside the commit transaction); `release()` lets it finish. */
  const hold = async (holder: string): Promise<{ done: Promise<{ status: number }>; release: () => void }> => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    hooks.afterLock = async (p) => {
      if (p.run.id !== holder) return;
      entered();
      await gate;
    };
    const done = as('alice').post(`/v1/runs/${holder}/transitions/go`).send({ input: {} }).then((r) => ({ status: r.status }));
    await inside;
    return { done, release };
  };

  beforeAll(async () => {
    hooks.afterPlan = async (p) => void attempts.set(p.run.id, (attempts.get(p.run.id) ?? 0) + 1);
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', {})).id;
    notes = (await makeTable(ws, 'alice', 'notes', [colReq('text', { key: 'src', unique: true }), colReq('text', { key: 'tag' })])).id;
    tasks = (await makeTable(ws, 'alice', 'tasks', [colReq('text', { key: 'code' })])).id;
    expect((await as('alice').post(`/v1/tables/${notes}/rows`).send({ values: { src: 'shared' } })).status).toBe(201);
    await makeWorkflow(ws, 'alice', {
      key: 'lock_wf',
      states: [st('start', 'initial'), st('ready', 'final')],
      transitions: [
        {
          key: 'go',
          name: 'Go',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: [eff({ key: 'mark', kind: 'update_row', table: notes, target: { lookup: { column: 'src', value: 'shared' } }, values: { tag: 'moved' } })],
        },
      ],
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

  test('a commit that waits longer than 4.5 s on a row another commit holds answers 409 lock_contention (two attempts), and writes nothing', async () => {
    await resetShared();
    const [holder, waiter] = [await newRun(), await newRun()];
    const held = await hold(holder);
    const at = Date.now();
    const r = await as('alice').post(`/v1/runs/${waiter}/transitions/go`).send({ input: {} });
    const ms = Date.now() - at;
    held.release();
    expect({ status: r.status, body: r.body }).toMatchObject({ status: 409, body: { code: 'conflict', details: { reason: 'lock_contention', retryable: true } } });
    // two attempts, each waiting out the 4.5 s lock_timeout: not an instant refusal, and not a hang
    expect(attempts.get(waiter)).toBe(2);
    expect(ms).toBeGreaterThanOrEqual(8_500);
    expect(ms).toBeLessThan(20_000);
    expect(await stateOf(waiter)).toBe('start');
    expect((await held.done).status).toBe(200);
    expect(await stateOf(holder)).toBe('ready');
    expect(await tagOf()).toBe('moved');
  });

  test('a holder that lets go inside the wait: the waiter commits', async () => {
    await resetShared();
    const [holder, waiter] = [await newRun(), await newRun()];
    const held = await hold(holder);
    setTimeout(() => held.release(), 2_000);
    const at = Date.now();
    const r = await as('alice').post(`/v1/runs/${waiter}/transitions/go`).send({ input: {} });
    const ms = Date.now() - at;
    expect({ status: r.status, body: r.status < 300 ? null : r.body }).toMatchObject({ status: 200 });
    // it did wait for the holder, and it did so inside the first attempt
    expect(ms).toBeGreaterThanOrEqual(1_500);
    expect(ms).toBeLessThan(4_500);
    expect(attempts.get(waiter)).toBe(1);
    expect((await held.done).status).toBe(200);
    expect(await stateOf(waiter)).toBe('ready');
    expect(await stateOf(holder)).toBe('ready');
    expect(await tagOf()).toBe('moved');
  });
});
