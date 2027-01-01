import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';

// SP3-00 R2: renaming a state or transition key in a draft rewrites the references to it. Tags `[engine]`, `[security]`.

jest.setTimeout(90_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

let ws: string;
let wf: WorkflowFixture;
let draftId: string;
let columnId: string;
const q = <T extends object>(sql: string, p: unknown[]) => adminSql<T>(sql, p);
const draftRow = async (table: 'states' | 'transitions', key: string): Promise<string> =>
  (await q<{ id: string }>(`select id from public.${table} where workspace_id = $1 and version_id = $2 and key = $3`, [ws, draftId, key]))[0]!.id;

beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  const table = await makeTable(ws, 'alice', `rk_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })]);
  columnId = (await q<{ id: string }>(`select id from public.data_columns where workspace_id = $1 and table_id = $2 and key = 'name'`, [ws, table.id]))[0]!.id;
  wf = await makeWorkflowFixture(ws, {
    status: 'published',
    states: ['a', 'b', 'c'],
    transitions: [
      { key: 'submit', allowedRoles: ['member'], from: 'a', to: 'b' },
      { key: 'approve', allowedRoles: ['member'], from: 'b', to: 'c', fourEyes: { notActorOf: 'submit' } },
    ],
  });
  const d = await as('alice').post(`/v1/workflows/${wf.id}/draft`);
  expect(d.status).toBe(200);
  draftId = (d.body as { id: string }).id;
  // workflow-wide references: shared by the published version and the draft
  await q(`insert into public.invokers (workspace_id, workflow_id, kind, mode, signal_transition_key) values ($1, $2, 'webhook', 'signal', 'submit')`, [ws, wf.id]);
  await q(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'b', $3, 'read')`, [ws, wf.id, columnId]);
  await q(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values ($1, $2, 's1', 'submit')`, [ws, wf.id]);
});

describe('[engine] renaming a transition key', () => {
  test('rewrites four-eyes and timers of the draft; keeps what the published version still uses; the published version is untouched', async () => {
    await q(`insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, transition_key) values ($1, $2, $3, 'nudge', 60, 'fire_transition', 'submit')`, [ws, draftId, await draftRow('states', 'a')]);
    const id = await draftRow('transitions', 'submit');
    const r = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'send' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id, key: 'send', previousKey: 'submit', dryRun: false, rewritten: { fourEyes: 1, stateTimers: 1, onPrecheckFailure: 0, emitterFallbacks: 0, invokers: 0, testSamples: 0 }, kept: { invokers: 1, testSamples: 1 } });
    expect((await q<{ k: string }>(`select transition_key k from public.workflow_test_samples where workspace_id = $1`, [ws]))[0]!.k).toBe('submit');
    const four = await q<{ v: string }>(`select four_eyes ->> 'notActorOf' v from public.transitions where workspace_id = $1 and version_id = $2 and key = 'approve'`, [ws, draftId]);
    expect(four[0]!.v).toBe('send');
    expect((await q<{ k: string }>(`select transition_key k from public.state_timers where workspace_id = $1 and version_id = $2`, [ws, draftId]))[0]!.k).toBe('send');
    expect((await q<{ k: string }>(`select signal_transition_key k from public.invokers where workspace_id = $1 and workflow_id = $2`, [ws, wf.id]))[0]!.k).toBe('submit');
    // the published version keeps its own key and four-eyes
    const pub = await q<{ key: string; v: string | null }>(`select key, four_eyes ->> 'notActorOf' v from public.transitions where workspace_id = $1 and version_id = $2 order by key`, [ws, wf.versionId]);
    expect(pub).toEqual([{ key: 'approve', v: 'submit' }, { key: 'submit', v: null }]);
  });

  test('failure-policy fallbacks in the draft follow the key: transitions\' onPrecheckFailure and emitters\' onFailure; the published version is untouched', async () => {
    const pol = (k: string) => JSON.stringify({ notify: ['member'], fireTransition: k });
    await q(`update public.transitions set on_precheck_failure = $3::jsonb where workspace_id = $1 and version_id = $2 and key = 'approve'`, [ws, draftId, pol('submit')]);
    await q(`insert into public.emitters (workspace_id, version_id, emit_on, target, on_failure) values ($1, $2, 'state_entered', 'event', $3::jsonb), ($1, $2, 'state_entered', 'event', $4::jsonb) `, [ws, draftId, JSON.stringify({ fireTransition: 'submit' }), JSON.stringify({ fireTransition: 'approve' })]);
    const id = await draftRow('transitions', 'submit');
    const dry = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'send', dryRun: true });
    expect(dry.body).toMatchObject({ dryRun: true, rewritten: { onPrecheckFailure: 1, emitterFallbacks: 1 } });
    expect((await q<{ v: string }>(`select on_precheck_failure ->> 'fireTransition' v from public.transitions where workspace_id = $1 and version_id = $2 and key = 'approve'`, [ws, draftId]))[0]!.v).toBe('submit');
    const r = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'send' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rewritten: { onPrecheckFailure: 1, emitterFallbacks: 1 } });
    const after = await q<{ v: string; n: string[] }>(`select on_precheck_failure ->> 'fireTransition' v, on_precheck_failure -> 'notify' n from public.transitions where workspace_id = $1 and version_id = $2 and key = 'approve'`, [ws, draftId]);
    expect(after[0]).toEqual({ v: 'send', n: ['member'] });
    const ems = await q<{ v: string }>(`select on_failure ->> 'fireTransition' v from public.emitters where workspace_id = $1 and version_id = $2 order by v`, [ws, draftId]);
    expect(ems.map((e) => e.v)).toEqual(['approve', 'send']);
    expect((await q<{ v: string }>(`select on_precheck_failure ->> 'fireTransition' v from public.transitions where workspace_id = $1 and id = $2`, [ws, wf.transitions.approve]))[0]!.v).toBeNull();
  });

  test('a key only the draft has moves the workflow-wide references with it', async () => {
    const mk = await as('alice').post(`/v1/workflow-versions/${draftId}/transitions`).send({ key: 'extra', name: 'Extra', fromStateKey: 'a', toStateKey: 'c' });
    expect(mk.status).toBe(201);
    await q(`insert into public.invokers (workspace_id, workflow_id, kind, mode, signal_transition_key) values ($1, $2, 'webhook', 'signal', 'extra')`, [ws, wf.id]);
    await q(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values ($1, $2, 's2', 'extra')`, [ws, wf.id]);
    const id = (mk.body as { id: string }).id;
    const dry = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'bonus', dryRun: true });
    const r = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'bonus' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rewritten: { invokers: 1, testSamples: 1 }, kept: { invokers: 0, testSamples: 0 } });
    expect({ ...(dry.body as object), dryRun: false }).toEqual(r.body);
    expect((await q<{ n: number }>(`select count(*)::int n from public.workflow_test_samples where workspace_id = $1 and transition_key = 'bonus'`, [ws]))[0]!.n).toBe(1);
    expect((await q<{ n: number }>(`select count(*)::int n from public.invokers where workspace_id = $1 and signal_transition_key = 'bonus'`, [ws]))[0]!.n).toBe(1);
  });

  test('a key that moves onto a key the published version has leaves the workflow-wide rows alone (a key swap cannot touch live behaviour)', async () => {
    const mk = await as('alice').post(`/v1/workflow-versions/${draftId}/transitions`).send({ key: 'approve2', name: 'Approve 2', fromStateKey: 'b', toStateKey: 'c' });
    expect(mk.status).toBe(201);
    await q(`insert into public.invokers (workspace_id, workflow_id, kind, mode, signal_transition_key) values ($1, $2, 'webhook', 'signal', 'approve2')`, [ws, wf.id]);
    await q(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values ($1, $2, 's3', 'approve2')`, [ws, wf.id]);
    // free the draft's own 'approve' first, as a swap does, so the new key is only a clash with the PUBLISHED version
    await as('alice').post(`/v1/transitions/${await draftRow('transitions', 'approve')}/rename`).send({ key: 'approve_old' });
    const id = (mk.body as { id: string }).id;
    const dry = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'approve', dryRun: true });
    const r = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'approve' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rewritten: { invokers: 0, testSamples: 0 }, kept: { invokers: 1, testSamples: 1 } });
    expect({ ...(dry.body as object), dryRun: false }).toEqual(r.body);
    expect((await q<{ k: string }>(`select signal_transition_key k from public.invokers where workspace_id = $1 and signal_transition_key like 'approve%'`, [ws]))[0]!.k).toBe('approve2');
    expect((await q<{ k: string }>(`select transition_key k from public.workflow_test_samples where workspace_id = $1 and name = 's3'`, [ws]))[0]!.k).toBe('approve2');
  });

  test('dryRun reports the same counts and writes nothing', async () => {
    const id = await draftRow('transitions', 'submit');
    const r = await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'send', dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dryRun: true, previousKey: 'submit', rewritten: { fourEyes: 1 } });
    expect((await q<{ key: string }>(`select key from public.transitions where workspace_id = $1 and id = $2`, [ws, id]))[0]!.key).toBe('submit');
    expect((await q<{ v: string }>(`select four_eyes ->> 'notActorOf' v from public.transitions where workspace_id = $1 and version_id = $2 and key = 'approve'`, [ws, draftId]))[0]!.v).toBe('submit');
  });

  test('a clash is duplicate_key, the same key is refused, an unknown id is 404, a published version is locked', async () => {
    const id = await draftRow('transitions', 'submit');
    expect((await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'approve' })).status).toBe(409);
    expect((await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'approve' })).body).toMatchObject({ code: 'duplicate_key' });
    expect((await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: 'submit' })).status).toBe(422);
    expect((await as('alice').post(`/v1/transitions/${id}/rename`).send({ key: '' })).status).toBe(422);
    expect((await as('alice').post(`/v1/transitions/${uuidv7()}/rename`).send({ key: 'x' })).status).toBe(404);
    const locked = await as('alice').post(`/v1/transitions/${wf.transitions.submit}/rename`).send({ key: 'send' });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ code: 'workflow_locked' });
  });

  test('[security] only a designer may rename, and a dryRun is no way around that', async () => {
    const id = await draftRow('transitions', 'submit');
    for (const body of [{ key: 'send' }, { key: 'send', dryRun: true }]) {
      expect([403, 404]).toContain((await as('bob').post(`/v1/transitions/${id}/rename`).send(body)).status);
    }
    expect((await q<{ key: string }>(`select key from public.transitions where workspace_id = $1 and id = $2`, [ws, id]))[0]!.key).toBe('submit');
  });
});

describe('[engine] renaming a state key', () => {
  test('column locks stay on a key the published version still uses', async () => {
    const id = await draftRow('states', 'b');
    const r = await as('alice').post(`/v1/states/${id}/rename`).send({ key: 'review' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id, key: 'review', previousKey: 'b', dryRun: false, rewritten: { stateColumnLocks: 0 }, kept: { stateColumnLocks: 1 } });
    expect((await q<{ k: string }>(`select state_key k from public.state_column_locks where workspace_id = $1 and workflow_id = $2`, [ws, wf.id]))[0]!.k).toBe('b');
    expect((await q<{ key: string }>(`select key from public.states where workspace_id = $1 and id = $2`, [ws, id]))[0]!.key).toBe('review');
  });

  test('a state renamed onto a key the published version has leaves the locks alone; the real run agrees with the dry run (no lock-key clash)', async () => {
    const mk = await as('alice').post(`/v1/workflow-versions/${draftId}/states`).send({ key: 'extra', name: 'Extra', kind: 'normal' });
    expect(mk.status).toBe(201);
    await q(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'extra', $3, 'hidden')`, [ws, wf.id, columnId]);
    // free the draft's own 'b' (the published version keeps it), so 'b' is a clash only with the published version
    await as('alice').post(`/v1/states/${await draftRow('states', 'b')}/rename`).send({ key: 'b_old' });
    const id = (mk.body as { id: string }).id;
    const dry = await as('alice').post(`/v1/states/${id}/rename`).send({ key: 'b', dryRun: true });
    const r = await as('alice').post(`/v1/states/${id}/rename`).send({ key: 'b' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rewritten: { stateColumnLocks: 0 }, kept: { stateColumnLocks: 1 } });
    expect({ ...(dry.body as object), dryRun: false }).toEqual(r.body);
    expect((await q<{ k: string; level: string }>(`select state_key k, level from public.state_column_locks where workspace_id = $1 order by state_key`, [ws]))).toEqual([{ k: 'b', level: 'read' }, { k: 'extra', level: 'hidden' }]);
  });

  test('a state only the draft has takes its column locks with it; clash and lock errors', async () => {
    const mk = await as('alice').post(`/v1/workflow-versions/${draftId}/states`).send({ key: 'extra', name: 'Extra', kind: 'normal' });
    expect(mk.status).toBe(201);
    await q(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'extra', $3, 'hidden')`, [ws, wf.id, columnId]);
    const id = (mk.body as { id: string }).id;
    const dry = await as('alice').post(`/v1/states/${id}/rename`).send({ key: 'bonus', dryRun: true });
    expect(dry.body).toMatchObject({ dryRun: true, rewritten: { stateColumnLocks: 1 } });
    expect((await q<{ n: number }>(`select count(*)::int n from public.state_column_locks where workspace_id = $1 and state_key = 'extra'`, [ws]))[0]!.n).toBe(1);
    const r = await as('alice').post(`/v1/states/${id}/rename`).send({ key: 'bonus' });
    expect(r.body).toMatchObject({ rewritten: { stateColumnLocks: 1 }, kept: { stateColumnLocks: 0 } });
    expect((await q<{ n: number }>(`select count(*)::int n from public.state_column_locks where workspace_id = $1 and state_key = 'bonus'`, [ws]))[0]!.n).toBe(1);
    expect((await as('alice').post(`/v1/states/${id}/rename`).send({ key: 'a' })).body).toMatchObject({ code: 'duplicate_key' });
    expect((await as('alice').post(`/v1/states/${wf.states.a}/rename`).send({ key: 'z' })).body).toMatchObject({ code: 'workflow_locked' });
    expect([403, 404]).toContain((await as('bob').post(`/v1/states/${id}/rename`).send({ key: 'q' })).status);
  });
});
