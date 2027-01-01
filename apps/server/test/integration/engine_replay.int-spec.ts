// SP2-03 follow-up: a dry run can replay a past move of a run that has ended or left the state (`replayOf` = a history entry id).
import type { RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';

describe('[engine] dry run replays a past move on an ended run', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let seq = 0;

  const counts = async (runId: string) =>
    (
      await adminSql<{ h: string; a: string; j: string; lv: string }>(
        `select (select count(*) from public.run_history where run_id = $1) h, (select count(*) from public.audit_log where target_id::text = $1::text) a, (select count(*) from public.jobs where run_id = $1) j, (select lock_version from public.workflow_runs where id = $1) lv`,
        [runId],
      )
    )[0];
  const replay = (runId: string, key: string, body: Record<string, unknown>, who: Parameters<typeof as>[0] = 'alice') =>
    as(who)
      .post(`/v1/runs/${runId}/transitions/${key}`)
      .send({ input: {}, ...body });
  const historyId = async (runId: string, key: string): Promise<string> => {
    const r = await as('alice').get(`/v1/runs/${runId}`);
    const e = (r.body.history as { id: string; kind: string; transitionKey: string | null }[]).find((h) => h.kind === 'transition' && h.transitionKey === key);
    if (!e) throw new Error(`no history entry for ${key}`);
    return e.id;
  };
  /** A run moved start -> awaiting -> done (ended). */
  const endedRun = async (): Promise<string> => {
    const n = ++seq;
    const w = await makeWorkflow(ws, 'alice', {
      key: `replay_wf_${n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'awaiting', name: 'Awaiting', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'awaiting' },
        { key: 'finish', name: 'Finish', fromStateKey: 'awaiting', toStateKey: 'done' },
      ],
      binding: { tableId, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
    });
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const row = await as('alice')
      .post(`/v1/tables/${tableId}/rows`)
      .send({ values: { name: 'Acme' } });
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    const id = (started.body as RunDTO).id;
    expect((await as('alice').post(`/v1/runs/${id}/transitions/approve`).send({ input: {} })).status).toBe(200);
    return id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await addRole(ws, 'ops', []);
    await setRoleKeys(ws, 'bob', ['ops']);
    tableId = (await makeTable(ws, 'alice', 'replay_rows', [colReq('text', { key: 'name' })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a run that left the state: the plain dry run is refused, the replay answers and writes nothing', async () => {
    const run = await endedRun();
    expect((await replay(run, 'approve', { dryRun: true })).status).toBe(409);
    const id = await historyId(run, 'approve');
    const before = await counts(run);
    const r = await replay(run, 'approve', { dryRun: true, replayOf: id });
    expect({ s: r.status, b: r.status === 200 ? null : r.body }).toEqual({ s: 200, b: null });
    expect(r.body.committed).toBe(false);
    expect(await counts(run)).toEqual(before);
  });

  test('an ended run: the replay answers (the plain dry run says the run is not running)', async () => {
    const run = await endedRun();
    expect((await as('alice').post(`/v1/runs/${run}/transitions/finish`).send({ input: {} })).status).toBe(200);
    expect((await replay(run, 'finish', { dryRun: true })).status).toBe(409);
    const before = await counts(run);
    const r = await replay(run, 'finish', { dryRun: true, replayOf: await historyId(run, 'finish') });
    expect(r.status).toBe(200);
    expect(r.body.committed).toBe(false);
    expect(await counts(run)).toEqual(before);
  });

  test('a replay is only a dry run, never forced', async () => {
    const run = await endedRun();
    const id = await historyId(run, 'approve');
    expect((await replay(run, 'approve', { replayOf: id })).status).toBe(422);
    expect((await replay(run, 'approve', { dryRun: true, replayOf: id, force: { reason: 'x' } })).status).toBe(422);
    expect((await replay(run, 'approve', { dryRun: true, replayOf: 'not-a-uuid' })).status).toBe(422);
  });

  test('the entry must be a move of this run with this key; otherwise not found', async () => {
    const run = await endedRun();
    const other = await endedRun();
    const id = await historyId(run, 'approve');
    expect((await replay(run, 'finish', { dryRun: true, replayOf: id })).status).toBe(404); // another move's entry
    expect((await replay(other, 'approve', { dryRun: true, replayOf: id })).status).toBe(404); // another run's entry
    expect((await replay(run, 'approve', { dryRun: true, replayOf: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
  });

  test("the replay judges the move with the caller's own access: bob (ops) is refused what the plain dry run refuses", async () => {
    const run = await endedRun();
    const id = await historyId(run, 'approve');
    const plain = await replay(run, 'approve', { dryRun: true }, 'bob');
    const r = await replay(run, 'approve', { dryRun: true, replayOf: id }, 'bob');
    expect(plain.status).not.toBe(200);
    expect(r.status).not.toBe(200);
    expect(r.status).not.toBe(500);
  });

  test('someone who cannot read the run learns nothing: 404', async () => {
    const run = await endedRun();
    const id = await historyId(run, 'approve');
    expect((await replay(run, 'approve', { dryRun: true, replayOf: id }, 'carol')).status).toBe(404);
  });
});
