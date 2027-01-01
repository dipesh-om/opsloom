// Track D Task 7 (with the lazy run-number sequence of Task 7b): standalone runs. Start, correlation key, cancel, the
// run reads and who may read a run. Bound runs are in workflow_bindings.int-spec.ts; `applyMove` (the one place a run
// changes state) is driven directly, since transitions arrive with Task 12.
import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@wb/types';
import type { EmitterInput, RunDTO, RunDetailDTO, RunSummaryDTO, TypeSchema } from '@wb/types';
import { sql } from 'kysely';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';
import { StartRunService } from '../../src/modules/engine/pipeline/start-run.service';
import { JobFailure } from '../../src/modules/engine/jobs/engine-job-runner';
import { type SignalFireRequest, SignalFireAdapter } from '../../src/modules/engine/automation/signal-fire.adapter';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import { FormsService } from '../../src/modules/forms/forms.service';
import { RealtimeService } from '../../src/modules/realtime/realtime.service';
import { RunMove, RUN_MOVE_HOOKS, type RunMoveHook } from '../../src/modules/engine/pipeline/run-move';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';
import { addRole, colReq, makeTable, dataSchemaOf, dropCreatedWorkspaces, grantPermissionRole, makeForm, makeWorkflow, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

/** A published start form: order_id and amount are required (the real `FormsService` validates it; `amount` is coerced to a number). */
const START_FORM = {
  schema_version: 3,
  settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
  sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields: [{ key: 'order_id', type: 'text', required: true }, { key: 'amount', type: 'number', required: true }] }],
  actions: [],
} as never;

const text = (): TypeSchema => ({ type: 'string', 'x-wb-type': 'text' });
const INPUT: TypeSchema = {
  type: 'object',
  'x-wb-type': 'object',
  properties: { order_id: text(), amount: { type: 'number', 'x-wb-type': 'number' }, priority: text() },
  required: ['order_id', 'amount'],
};

/**
 * Publish now refuses these configurations (`emitter_config` and friends), but the handlers keep the same checks as a
 * backstop, and those are what these tests exercise. An emitter whose config carries `__force` is published with the rest
 * of its config (which must validate) and then has `__force` written over it, in one transaction with the published-graph
 * lock trigger switched off for that session (`session_replication_role = replica`).
 */
async function forceConfigs(versionId: string): Promise<void> {
  const c = await adminClient();
  try {
    await c.query('begin');
    await c.query(`set local session_replication_role = replica`);
    await c.query(`update public.emitters set config = config -> '__force' where version_id = $1 and config ? '__force'`, [versionId]);
    await c.query('commit');
  } catch (err) {
    await c.query('rollback');
    throw err;
  } finally {
    c.release();
  }
}

describe('[workflows] standalone runs', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let po: string;
  let poVersion: string;

  const start = (user: SeedUser, wf: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    as(user).post(`/v1/workflows/${wf}/runs`).send({ input, ...extra });
  const ctxOf = (userId: string): TenantContext => ({
    workspaceId: ws,
    requestId: `t7-${randomUUID()}`,
    actor: { kind: 'user', userId, roles: [], attributes: {} },
  });
  const seqExists = async (wf: string): Promise<boolean> =>
    (await adminSql(`select 1 from pg_sequences where schemaname = $1 and sequencename = $2`, [dataSchemaOf(ws), `s_wf_${wf.replace(/-/g, '')}`])).length === 1;

  const publishedStandalone = async (key: string): Promise<{ workflowId: string; versionId: string }> => {
    const w = await makeWorkflow(ws, 'alice', {
      key,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'to_review', name: 'To review', fromStateKey: 'start', toStateKey: 'review' },
        { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
      ],
    });
    await adminSql(`update public.workflow_versions set input_schema = $2::jsonb where id = $1`, [w.versionId, JSON.stringify(INPUT)]);
    return w;
  };

  /** The fail-closed stand-in between tests: signalling is refused for good. */
  const notAvailable = async (): Promise<{ runId: string }> => {
    throw new JobFailure('signal firing not available', { permanent: true });
  };
  // Task 8: `SignalFireAdapter` is the pipeline's signal entry; the tests stand in a fake that does what the pipeline will (a real `applyMove`)
  let signalImpl: SignalFireAdapter['fire'] = (ctx, req) => notAvailable();
  let realSignalFire: SignalFireAdapter['fire'];
  const pipelineHooks: PipelineHooks = {};

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' }, providers: [{ provide: PIPELINE_HOOKS, useValue: pipelineHooks }] });
    // `SignalFireAdapter.prototype.fire` is spied: `signalImpl` is the fake, or `realSignalFire`
    // (the original method on the app's adapter) for the real pipeline.
    const adapter = t.app.get(SignalFireAdapter);
    const originalFire = SignalFireAdapter.prototype.fire;
    realSignalFire = (ctx, req) => originalFire.call(adapter, ctx, req);
    jest.spyOn(SignalFireAdapter.prototype, 'fire').mockImplementation((ctx, req) => signalImpl(ctx, req));
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    ({ workflowId: po, versionId: poVersion } = await publishedStandalone('po'));
    expect((await as('alice').patch(`/v1/workflows/${po}`).send({ correlationPath: 'order_id' })).status).toBe(200);
    // bob may start po; dave holds monitor_runs; carol holds nothing
    await addRole(ws, 'buyer', []);
    await setRoleKeys(ws, 'bob', ['buyer']);
    expect((await as('alice').put(`/v1/workflows/${po}/access/buyer`).send({ canStart: true, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false })).status).toBe(200);
    await grantPermissionRole(ws, 'dave', 'run_monitor', ['monitor_runs']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('start: initial state, history, correlation key from correlation_path', async () => {
    const r = (await start('alice', po, { order_id: 'O-1', amount: 5 })).body as RunDTO;
    expect(r).toMatchObject({ status: 'running', state: { key: 'start' }, runNo: 1, workflowId: po, tableId: null, rowId: null, statusColumnId: null, startedBy: SEED.users.alice });
    expect(r.context).toEqual({ order_id: 'O-1', amount: 5 });
    const d = (await as('alice').get(`/v1/runs/${r.id}`)).body as RunDetailDTO;
    expect(d.history).toHaveLength(1);
    expect(d.history[0]).toMatchObject({ kind: 'start', fromState: null, toState: { key: 'start' }, actorKind: 'user', actorId: SEED.users.alice });
    expect(d.history[0].changes).toEqual({ order_id: { from: null, to: 'O-1' }, amount: { from: null, to: 5 } });
    expect(d.history[0].input).toEqual({ order_id: 'O-1', amount: 5 });
    expect(d.context).toEqual({ order_id: 'O-1', amount: 5 });
    expect(d.lineage).toMatchObject({ parentRunId: null, rootRunId: r.id, depth: 0 });
    const [row] = await adminSql<{ correlation_key: string; lock_version: number; completed_at: unknown }>(
      `select correlation_key, lock_version, completed_at from workflow_runs where id = $1`,
      [r.id],
    );
    expect(row.correlation_key).toBe('O-1');
    expect(row.lock_version).toBe(1);
    expect(row.completed_at).toBeNull();
  });

  test('without a correlation_path the correlation key is the run id', async () => {
    const other = (await publishedStandalone('no_corr')).workflowId;
    const r = (await start('alice', other, { order_id: 'X', amount: 1 })).body as RunDTO;
    expect((await adminSql<{ correlation_key: string }>(`select correlation_key from workflow_runs where id = $1`, [r.id]))[0].correlation_key).toBe(r.id);
  });

  test('input_schema violation → 422 type_mismatch naming the boundary', async () => {
    const r = await start('alice', po, { order_id: 'O-2' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('type_mismatch');
    expect(r.body.details.boundary).toBe('workflow:po input');
    expect(r.body.details.issues.map((i: { path: string }) => i.path)).toContain('amount');
    expect(await adminSql(`select 1 from workflow_runs where workflow_id = $1 and correlation_key = 'O-2'`, [po])).toHaveLength(0);
  });

  test('no published version → cannot_start', async () => {
    const d = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'unpublished', name: 'Unpublished' })).body;
    const r = await start('alice', d.id, {});
    expect(r.body.code).toBe('cannot_start'); // 403 by the frozen catalog family (02 §6), not the plan's 422
    expect(r.body.message).toMatch(/no published version yet/);
    expect(await seqExists(d.id)).toBe(false);
  });

  test('manual invoker defaults merge under the input', async () => {
    const wf = (await publishedStandalone('defaults')).workflowId;
    await adminSql(
      `insert into public.invokers (workspace_id, workflow_id, kind, mode, config, enabled) values ($1, $2, 'manual', 'start', $3::jsonb, true)`,
      [ws, wf, JSON.stringify({ defaults: { priority: 'low', amount: 7, extra: true } })],
    );
    const r = (await start('alice', wf, { order_id: 'D-1', priority: 'high' })).body as RunDTO;
    expect(r.context).toEqual({ order_id: 'D-1', priority: 'high', amount: 7, extra: true });
    // a disabled manual invoker contributes nothing
    const wf2 = (await publishedStandalone('defaults2')).workflowId;
    await adminSql(
      `insert into public.invokers (workspace_id, workflow_id, kind, mode, config, enabled) values ($1, $2, 'manual', 'start', $3::jsonb, false)`,
      [ws, wf2, JSON.stringify({ defaults: { amount: 1 } })],
    );
    expect((await start('alice', wf2, { order_id: 'D-2' })).status).toBe(422);
  });

  test('a pinned start form validates the input through the real FormsService (invalid_form) and its values become the context', async () => {
    const wf = (await publishedStandalone('with_form')).workflowId;
    const form = await makeForm(ws, { definition: START_FORM, publish: true });
    await adminSql(`update public.workflow_versions set start_form_id = $2, start_form_version_id = $3 where workflow_id = $1`, [wf, form.formId, form.versionId]);
    const forms = t.app.get(FormsService);
    expect(forms).toBeInstanceOf(FormsService);
    const spy = jest.spyOn(forms, 'validateSubmission');
    try {
      const bad = await start('alice', wf, { order_id: 'F-1' });
      expect(bad.status).toBe(422);
      expect(bad.body).toMatchObject({ code: 'invalid_form', details: { errors: { amount: 'Required' } } });
      expect(spy.mock.calls[0][1]).toBe(form.versionId);
      expect(spy.mock.calls[0][3]).toMatchObject({ run: null, workflow: { id: wf }, actor: { id: SEED.users.alice } });
      expect(await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [wf])).toHaveLength(0);
      // the form's own coercion: the string "3" is stored as the number 3; an input key the form does not have is dropped
      const ok = await start('alice', wf, { order_id: 'F-2', amount: '3', stray: 'x' });
      expect(ok.status).toBe(201);
      expect(ok.body.context).toEqual({ order_id: 'F-2', amount: 3 });
    } finally {
      spy.mockRestore();
    }
  });

  test('start needs can_start: carol → 403 cannot_start, bob (role with can_start) may', async () => {
    const denied = await start('carol', po, { order_id: 'P-1', amount: 1 });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('cannot_start');
    const ok = await start('bob', po, { order_id: 'P-2', amount: 1 });
    expect(ok.status).toBe(201);
    expect(ok.body.startedBy).toBe(SEED.users.bob);
  });

  test('a standalone workflow refuses rowRef and createRow', async () => {
    const r = await start('alice', po, { order_id: 'R-1', amount: 1 }, { rowRef: { tableId: uuidv7(), rowId: uuidv7() } });
    expect(r.status).toBe(422);
  });

  test('cancel: starter can, a stranger cannot; cancelled run rejects cancel again', async () => {
    const aliceRun = (await start('alice', po, { order_id: 'C-1', amount: 1 })).body.id as string;
    expect((await as('carol').post(`/v1/runs/${aliceRun}/cancel`).send({})).status).toBe(404); // carol cannot read it
    const c = await as('alice').post(`/v1/runs/${aliceRun}/cancel`).send({ reason: 'dup' });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('cancelled');
    expect(c.body.state).toMatchObject({ key: 'start' });
    const d = (await as('alice').get(`/v1/runs/${aliceRun}`)).body as RunDetailDTO;
    expect(d.history.map((h) => h.kind)).toEqual(['start', 'cancel']);
    expect(d.history[1]).toMatchObject({ note: 'dup', actorKind: 'user', actorId: SEED.users.alice });
    const [row] = await adminSql<{ completed_at: unknown; lock_version: number }>(`select completed_at, lock_version from workflow_runs where id = $1`, [aliceRun]);
    expect(row.completed_at).not.toBeNull();
    expect(row.lock_version).toBe(2);
    const again = await as('alice').post(`/v1/runs/${aliceRun}/cancel`).send({});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('run_not_running');
  });

  test('cancel by someone who can read but did not start needs monitor_runs; dave (monitor_runs) may, bob (a reader, not the starter) may not', async () => {
    const run = (await start('alice', po, { order_id: 'C-2', amount: 1 })).body.id as string;
    // bob can_start but never touched this run: cannot read it
    expect((await as('bob').post(`/v1/runs/${run}/cancel`).send({})).status).toBe(404);
    // give bob can_view_runs: he can read the run but is neither starter nor monitor
    expect((await as('alice').put(`/v1/workflows/${po}/access/buyer`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    expect((await as('bob').get(`/v1/runs/${run}`)).status).toBe(200);
    const denied = await as('bob').post(`/v1/runs/${run}/cancel`).send({});
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'missing_permission', details: { permission: 'monitor_runs' } });
    expect((await as('dave').post(`/v1/runs/${run}/cancel`).send({})).body.status).toBe('cancelled');
    expect((await as('alice').put(`/v1/workflows/${po}/access/buyer`).send({ canStart: true, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false })).status).toBe(200);
  });

  test('cancel cancels the pending timers of the run', async () => {
    const w = await makeWorkflow(ws, 'alice', {
      key: 'timed',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      timers: [{ key: 'nudge', stateKey: 'start', afterMinutes: 60, businessHours: false, action: 'notify', transitionKey: null, roles: ['admin'] }],
    });
    const run = (await start('alice', w.workflowId, {})).body.id as string;
    // (Task 16) starting the run scheduled its state's timer itself
    expect((await adminSql<{ status: string }>(`select status from run_timers where run_id = $1`, [run])).map((r) => r.status)).toEqual(['pending']);
    expect((await as('alice').post(`/v1/runs/${run}/cancel`).send({})).status).toBe(200);
    expect((await adminSql<{ status: string }>(`select status from run_timers where run_id = $1`, [run])).map((r) => r.status)).toEqual(['cancelled']);
  });

  test('who reads a run: starter, monitor_runs, can_view_runs, an actor of the run; nobody else', async () => {
    const run = (await start('bob', po, { order_id: 'V-1', amount: 1 })).body.id as string;
    expect((await as('bob').get(`/v1/runs/${run}`)).status).toBe(200); // starter
    expect((await as('alice').get(`/v1/runs/${run}`)).status).toBe(200); // owner
    expect((await as('dave').get(`/v1/runs/${run}`)).status).toBe(200); // monitor_runs
    const stranger = await as('carol').get(`/v1/runs/${run}`);
    expect(stranger.status).toBe(404);
    expect(stranger.body.code).toBe('not_found');
    // "acted on by": a history entry whose actor is carol
    await adminSql(`insert into run_history (workspace_id, run_id, kind, actor_kind, actor_id) values ($1, $2, 'step', 'user', $3)`, [ws, run, SEED.users.carol]);
    expect((await as('carol').get(`/v1/runs/${run}`)).status).toBe(200);
    // an unknown or malformed id is 404 too
    expect((await as('alice').get(`/v1/runs/${randomUUID()}`)).status).toBe(404);
    expect((await as('alice').get(`/v1/runs/nope`)).status).toBe(404);
  });

  test('GET /runs pages newest first, filters, and lists only what the caller may read', async () => {
    const wf = (await publishedStandalone('listed')).workflowId;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await start('alice', wf, { order_id: `L-${i}`, amount: i })).body.id);
    const p1 = (await as('alice').get(`/v1/workspaces/${ws}/runs`).query({ workflow: wf, limit: 2 })).body;
    expect(p1.items.map((r: RunSummaryDTO) => r.id)).toEqual([ids[2], ids[1]]);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = (await as('alice').get(`/v1/workspaces/${ws}/runs`).query({ workflow: wf, limit: 2, before: p1.nextCursor })).body;
    expect(p2.items.map((r: RunSummaryDTO) => r.id)).toEqual([ids[0]]);
    expect(p2.nextCursor).toBeNull();
    expect(p1.items[0]).toMatchObject({ workflowId: wf, workflowName: 'listed', status: 'running', state: { key: 'start', name: 'Start' } });
    await adminSql(`update workflow_runs set status = 'completed' where id = $1`, [ids[0]]);
    const done = (await as('alice').get(`/v1/workspaces/${ws}/runs`).query({ workflow: wf, status: 'completed' })).body;
    expect(done.items.map((r: RunSummaryDTO) => r.id)).toEqual([ids[0]]);
    // carol reads none, dave (monitor_runs) all
    expect((await as('carol').get(`/v1/workspaces/${ws}/runs`).query({ workflow: wf })).body.items).toEqual([]);
    expect((await as('dave').get(`/v1/workspaces/${ws}/runs`).query({ workflow: wf })).body.items).toHaveLength(3);
    // bob started none of these
    expect((await as('bob').get(`/v1/workspaces/${ws}/runs`).query({ workflow: wf })).body.items).toEqual([]);
    expect((await as('alice').get(`/v1/workspaces/${ws}/runs`).query({ limit: 500 })).status).toBe(422);
  });

  test('a pinned start form version that is a draft (or gone) is not_found and starts nothing', async () => {
    const wf = (await publishedStandalone('draft_form')).workflowId;
    const form = await makeForm(ws, { definition: START_FORM, publish: false });
    await adminSql(`update public.workflow_versions set start_form_id = $2, start_form_version_id = $3 where workflow_id = $1`, [wf, form.formId, form.versionId]);
    const r = await start('alice', wf, { order_id: 'CF-1', amount: 1 });
    expect(r.status).toBe(404);
    expect(await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [wf])).toHaveLength(0);
  });

  test('a run of another workspace is 404 on get, cancel and start, and never in GET /runs', async () => {
    const other = (await makeWorkspace('bob')).id; // alice is not a member
    const foreign = await makeWorkflow(other, 'bob', {
      key: 'foreign',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    const run = (await as('bob').post(`/v1/workflows/${foreign.workflowId}/runs`).send({ input: {} }));
    expect(run.status).toBe(201);
    const runId = run.body.id as string;
    expect((await as('alice').get(`/v1/runs/${runId}`)).status).toBe(404);
    expect((await as('alice').post(`/v1/runs/${runId}/cancel`).send({})).status).toBe(404);
    expect((await as('alice').post(`/v1/workflows/${foreign.workflowId}/runs`).send({ input: {} })).status).toBe(404);
    const own = (await as('alice').get(`/v1/workspaces/${ws}/runs`).query({ limit: 100 })).body.items as RunSummaryDTO[];
    expect(own.map((r) => r.id)).not.toContain(runId);
    expect([403, 404]).toContain((await as('alice').get(`/v1/workspaces/${other}/runs`)).status);
    // the same ids through the service, with alice's context for this workspace: nothing leaks either
    const svc = t.app.get(StartRunService);
    await expect(svc.start(ctxOf(SEED.users.alice), { workflowId: foreign.workflowId, input: {}, startedBy: SEED.users.alice })).rejects.toMatchObject({ code: 'not_found' });
    expect((await as('bob').get(`/v1/runs/${runId}`)).status).toBe(200);
  });

  test('GET /runs scans past candidates the caller may not read (rounds and the scan budget)', async () => {
    const wf = (await publishedStandalone('scan')).workflowId;
    const canStart = { canStart: true, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false };
    expect((await as('alice').put(`/v1/workflows/${wf}/access/buyer`).send(canStart)).status).toBe(200);
    // bob (can_start via buyer) starts the oldest run; the rest belong to alice
    const mine = (await start('bob', wf, { order_id: 'S-0', amount: 1 })).body as RunDTO;
    const [{ version_id: versionId, current_state_id: stateId }] = await adminSql<{ version_id: string; current_state_id: string }>(`select version_id, current_state_id from workflow_runs where id = $1`, [mine.id]);
    await adminSql(
      `insert into workflow_runs (workspace_id, run_no, workflow_id, version_id, status, current_state_id, started_by, started_at)
       select $1, 100 + g, $2, $3, 'running', $4, $5, now() + (g || ' seconds')::interval from generate_series(1, 230) g`,
      [ws, wf, versionId, stateId, SEED.users.alice],
    );
    const list = async (user: SeedUser, query: Record<string, unknown>) => (await as(user).get(`/v1/workspaces/${ws}/runs`).query(query)).body as { items: RunSummaryDTO[]; nextCursor: string | null };
    // ~30 candidates, 1 readable: found within one call (second batch)
    const few = await adminSql<{ n: string }>(`select count(*)::text n from workflow_runs where workflow_id = $1`, [wf]);
    expect(Number(few[0].n)).toBe(231);
    // budget: 10 rounds x 20 candidates cannot reach the oldest of 231, so the page is empty with a cursor to continue from
    const first = await list('bob', { workflow: wf, limit: 5 });
    expect(first.items).toEqual([]);
    expect(first.nextCursor).not.toBeNull();
    let cursor = first.nextCursor;
    let found: RunSummaryDTO[] = [];
    for (let i = 0; i < 5 && cursor && found.length === 0; i++) {
      const page = await list('bob', { workflow: wf, limit: 5, before: cursor });
      found = page.items;
      cursor = page.nextCursor;
    }
    expect(found.map((r) => r.id)).toEqual([mine.id]);
    expect(cursor).toBeNull();
    // alice reads all of them: newest first, a full page with a cursor
    const all = await list('alice', { workflow: wf, limit: 5 });
    expect(all.items).toHaveLength(5);
    expect(all.nextCursor).not.toBeNull();
    // a small candidate set: 1 of ~30 readable is found in a single call
    const wf2 = (await publishedStandalone('scan_small')).workflowId;
    expect((await as('alice').put(`/v1/workflows/${wf2}/access/buyer`).send(canStart)).status).toBe(200);
    const mine2 = (await start('bob', wf2, { order_id: 'S-1', amount: 1 })).body as RunDTO;
    for (let i = 0; i < 29; i++) await start('alice', wf2, { order_id: `S-${i + 2}`, amount: 1 });
    const one = await list('bob', { workflow: wf2, limit: 5 });
    expect(one.items.map((r) => r.id)).toEqual([mine2.id]);
    expect(one.nextCursor).toBeNull();
  });

  describe('worker starts (invoker jobs)', () => {
    test('withWorker start: startedBy null, parent chain depth + 1 under the same root', async () => {
      const wf = (await publishedStandalone('worker_start')).workflowId;
      const svc = t.app.get(StartRunService);
      const system = { workspaceId: ws, requestId: `t7w-${randomUUID()}`, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } };
      const root = await svc.start(system, { workflowId: wf, input: { order_id: 'W-1', amount: 1 }, startedBy: null });
      const [rootRow] = await adminSql<{ started_by: string | null; depth: number; root_run_id: string; parent_run_id: string | null }>(`select started_by, depth, root_run_id, parent_run_id from workflow_runs where id = $1`, [root.id]);
      expect(rootRow).toEqual({ started_by: null, depth: 0, root_run_id: root.id, parent_run_id: null });
      expect(root.startedBy).toBeNull();
      const child = await svc.start(system, { workflowId: wf, input: { order_id: 'W-2', amount: 1 }, startedBy: null, parent: { runId: root.id, rootRunId: root.id, depth: 0 } });
      const grand = await svc.start(system, { workflowId: wf, input: { order_id: 'W-3', amount: 1 }, startedBy: null, parent: { runId: child.id, rootRunId: root.id, depth: 1 } });
      const rows = await adminSql<{ id: string; depth: number; root_run_id: string; parent_run_id: string | null }>(`select id, depth, root_run_id, parent_run_id from workflow_runs where id = any($1::uuid[]) order by depth`, [[root.id, child.id, grand.id]]);
      expect(rows.map((r) => [r.depth, r.root_run_id, r.parent_run_id])).toEqual([
        [0, root.id, null],
        [1, root.id, root.id],
        [2, root.id, child.id],
      ]);
      const h = (await as('alice').get(`/v1/runs/${grand.id}`)).body as RunDetailDTO;
      expect(h.lineage).toEqual({ parentRunId: child.id, rootRunId: root.id, depth: 2 });
      expect(h.history[0]).toMatchObject({ kind: 'start', actorKind: 'system', actorId: null });
    });
  });

  describe('run numbers (Rev 7 H4, Rev 7b F12)', () => {
    test('creating a workflow creates no sequence', async () => {
      const wf = (await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: 'lazy', name: 'Lazy' })).body;
      expect(await seqExists(wf.id)).toBe(false);
    });

    test('the first start creates the sequence lazily; five concurrent first starts get 1..5', async () => {
      const wf = (await publishedStandalone('lazy2')).workflowId;
      expect(await seqExists(wf)).toBe(false);
      const res = await Promise.all(Array.from({ length: 5 }, (_, i) => start('alice', wf, { order_id: `Z-${i}`, amount: 1 })));
      expect(res.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
      expect(res.map((r) => r.body.runNo).sort()).toEqual([1, 2, 3, 4, 5]);
      expect(await seqExists(wf)).toBe(true);
    });

    test('run_no comes from the per-workflow sequence and a start does not lock the workflows row', async () => {
      const wf = (await publishedStandalone('nolock')).workflowId;
      expect((await start('alice', wf, { order_id: 'S-0', amount: 1 })).body.runNo).toBe(1);
      const c = await (await import('../support/db')).adminClient();
      try {
        await c.query('begin');
        await c.query(`update public.workflows set name = name where id = $1`, [wf]); // another session keeps the row locked
        const r = await start('alice', wf, { order_id: 'S-1', amount: 1 }).timeout(4000);
        expect(r.status).toBe(201);
        expect(r.body.runNo).toBe(2);
      } finally {
        await c.query('rollback');
        c.release();
      }
    });

    test('20 concurrent starts get 20 distinct run numbers', async () => {
      const wf = (await publishedStandalone('many')).workflowId;
      const res = await Promise.all(Array.from({ length: 20 }, (_, i) => start('alice', wf, { order_id: `M-${i}`, amount: 1 })));
      expect(res.every((r) => r.status === 201)).toBe(true);
      expect(new Set(res.map((r) => r.body.runNo)).size).toBe(20);
    });

    test('a start refused after nextval leaves a gap, never a duplicate', async () => {
      const wf = (await publishedStandalone('gap')).workflowId;
      expect((await start('alice', wf, { order_id: 'G-1', amount: 1 })).body.runNo).toBe(1);
      // a hand-made run 3 makes the start that takes number 3 fail at the run insert, after nextval
      const versionId = (await adminSql<{ published_version_id: string }>(`select published_version_id from workflows where id = $1`, [wf]))[0].published_version_id;
      await adminSql(`insert into workflow_runs (workspace_id, run_no, workflow_id, version_id, status) values ($1, 3, $2, $3, 'completed')`, [ws, wf, versionId]);
      expect((await start('alice', wf, { order_id: 'G-2', amount: 1 })).body.runNo).toBe(2);
      const clash = await start('alice', wf, { order_id: 'G-3', amount: 1 });
      expect(clash.status).toBe(409);
      const next = await start('alice', wf, { order_id: 'G-4', amount: 1 });
      expect(next.status).toBe(201);
      expect(next.body.runNo).toBe(4);
    });
  });

  describe('idempotent starts (Rev 7 H6, Rev 7b F4)', () => {
    const runsOf = async (wf: string, orderId: string): Promise<number> =>
      (await adminSql(`select 1 from workflow_runs where workflow_id = $1 and context->>'order_id' = $2`, [wf, orderId])).length;
    const withKey = (user: SeedUser, wf: string, key: string, input: Record<string, unknown>) =>
      as(user).post(`/v1/workflows/${wf}/runs`).set('Idempotency-Key', key).send({ input });

    test('the same Idempotency-Key and body start one run and replay the RunDTO (same id and runNo)', async () => {
      const wf = (await publishedStandalone('idem1')).workflowId;
      const a = await withKey('alice', wf, 'S-K1-idem1', { order_id: 'I-1', amount: 2 });
      const b = await withKey('alice', wf, 'S-K1-idem1', { order_id: 'I-1', amount: 2 });
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect(b.headers['idempotent-replayed']).toBeDefined();
      expect(b.body).toEqual(a.body);
      expect(b.body.runNo).toBe(1);
      expect(await runsOf(wf, 'I-1')).toBe(1);
      // the next start takes the next number: the replay consumed none
      expect((await start('alice', wf, { order_id: 'I-2', amount: 1 })).body.runNo).toBe(2);
    });

    test('same key, different body -> 422 idempotency_mismatch; nothing is started', async () => {
      const wf = (await publishedStandalone('idem2')).workflowId;
      expect((await withKey('alice', wf, 'S-K1-idem2', { order_id: 'I-1', amount: 2 })).status).toBe(201);
      const r = await withKey('alice', wf, 'S-K1-idem2', { order_id: 'I-9', amount: 2 });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('idempotency_mismatch');
      expect(await runsOf(wf, 'I-9')).toBe(0);
    });

    test('concurrent repeats of one key start exactly one run (the loser is 409 idempotency_in_progress or a replay)', async () => {
      const wf = (await publishedStandalone('idem3')).workflowId;
      const res = await Promise.all(Array.from({ length: 4 }, () => withKey('alice', wf, 'S-K1-idem3', { order_id: 'I-1', amount: 2 })));
      for (const r of res) expect([201, 409]).toContain(r.status);
      expect(res.filter((r) => r.status === 409).every((r) => r.body.code === 'idempotency_in_progress')).toBe(true);
      expect(res.some((r) => r.status === 201)).toBe(true);
      expect(new Set(res.filter((r) => r.status === 201).map((r) => r.body.id)).size).toBe(1);
      expect(await runsOf(wf, 'I-1')).toBe(1);
    });

    test('the key is scoped per actor: alice and bob with the same key start two runs', async () => {
      const wf = (await publishedStandalone('idem4')).workflowId;
      expect((await as('alice').put(`/v1/workflows/${wf}/access/buyer`).send({ canStart: true, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false })).status).toBe(200);
      const a = await withKey('alice', wf, 'S-K2-shared', { order_id: 'I-1', amount: 2 });
      const b = await withKey('bob', wf, 'S-K2-shared', { order_id: 'I-1', amount: 2 });
      expect([a.status, b.status]).toEqual([201, 201]);
      expect(a.body.id).not.toBe(b.body.id);
      expect(await runsOf(wf, 'I-1')).toBe(2);
    });

    test('a start refused after the key was bound leaves no stored response (the key stays usable)', async () => {
      const wf = (await publishedStandalone('idem5')).workflowId;
      const bad = await withKey('alice', wf, 'S-K3-refused', { order_id: 'I-1' }); // amount is required
      expect(bad.status).toBe(422);
      expect(bad.body.code).toBe('type_mismatch');
      expect(await adminSql(`select 1 from request_idempotency where workspace_id = $1 and key = 'S-K3-refused'`, [ws])).toHaveLength(0);
      expect((await withKey('alice', wf, 'S-K3-refused', { order_id: 'I-1', amount: 1 })).status).toBe(201);
    });
  });

  describe('job-driven start dedupe (Rev 7b F4)', () => {
    const system = () => ({ workspaceId: ws, requestId: `t7j-${randomUUID()}`, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } });
    const jobRow = async (key: string): Promise<{ id: string; idempotencyKey: string }> => {
      const id = uuidv7();
      await adminSql(`insert into public.jobs (workspace_id, id, kind, queue, idempotency_key) values ($1, $2, 'invoke', 'wb_jobs', $3)`, [ws, id, key]);
      return { id, idempotencyKey: key };
    };

    test('a start with the same job twice starts one run, writes jobs.result and no request_idempotency row', async () => {
      const wf = (await publishedStandalone('jobdedupe')).workflowId;
      const svc = t.app.get(StartRunService);
      const job = await jobRow('ev1:invoke:inv1');
      const before = (await adminSql<{ n: string }>(`select count(*)::text n from request_idempotency where workspace_id = $1`, [ws]))[0].n;
      const a = await svc.start(system(), { workflowId: wf, input: { order_id: 'J-1', amount: 1 }, startedBy: null, job });
      const b = await svc.start(system(), { workflowId: wf, input: { order_id: 'J-1', amount: 1 }, startedBy: null, job });
      expect(b.id).toBe(a.id);
      expect(b.runNo).toBe(a.runNo);
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [wf])).length).toBe(1);
      expect((await adminSql<{ r: string }>(`select result->>'runId' r from public.jobs where workspace_id = $1 and id = $2`, [ws, job.id]))[0].r).toBe(a.id);
      expect((await adminSql<{ n: string }>(`select count(*)::text n from request_idempotency where workspace_id = $1`, [ws]))[0].n).toBe(before);
    });

    test('a job start called inside a transaction is refused (it would wait on the runner\'s own job lock)', async () => {
      const wf = (await publishedStandalone('jobintx')).workflowId;
      const svc = t.app.get(StartRunService);
      const job = await jobRow('ev4:invoke:inv1');
      await expect(
        db.withWorker(ws, `t7j-${randomUUID()}`, () => svc.start(system(), { workflowId: wf, input: { order_id: 'J-4', amount: 1 }, startedBy: null, job })),
      ).rejects.toMatchObject({ code: 'internal' });
    });

    test('concurrent starts of one job start one run; a start that fails leaves jobs.result unset', async () => {
      const wf = (await publishedStandalone('jobrace')).workflowId;
      const svc = t.app.get(StartRunService);
      const job = await jobRow('ev2:invoke:inv1');
      const res = await Promise.all(Array.from({ length: 4 }, () => svc.start(system(), { workflowId: wf, input: { order_id: 'J-2', amount: 1 }, startedBy: null, job })));
      expect(new Set(res.map((r) => r.id)).size).toBe(1);
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [wf])).length).toBe(1);
      const bad = await jobRow('ev3:invoke:inv1');
      await expect(svc.start(system(), { workflowId: wf, input: { order_id: 'J-3' }, startedBy: null, job: bad })).rejects.toMatchObject({ code: 'type_mismatch' });
      expect((await adminSql<{ r: string | null }>(`select result->>'runId' r from public.jobs where workspace_id = $1 and id = $2`, [ws, bad.id]))[0].r).toBeNull();
    });
  });

  describe('applyMove: the one place a run changes state', () => {
    let move: RunMove;
    beforeAll(() => {
      move = t.app.get(RunMove);
    });

    const load = async (runId: string) => {
      const run = (await adminSql(`select * from workflow_runs where id = $1`, [runId]))[0];
      const states = await adminSql<{ id: string; key: string; kind: string }>(`select id, key, kind from states where version_id = $1`, [run.version_id as string]);
      return { run, states };
    };

    test('a move to a final state completes the run: lock_version + 1, completed_at, context merge, history diff', async () => {
      const wf = (await publishedStandalone('mv_final')).workflowId;
      const started = (await start('alice', wf, { order_id: 'A-1', amount: 1 })).body as RunDTO;
      const { run, states } = await load(started.id);
      const from = states.find((s) => s.key === 'start')!;
      const to = states.find((s) => s.key === 'done')!;
      const ctx = ctxOf(SEED.users.alice);
      const res = await db.withTenant(ctx, (tx) =>
        move.applyMove(tx, {
          run: run as never,
          from: from as never,
          to: to as never,
          transition: null,
          kind: 'transition',
          actor: ctx.actor,
          input: {},
          contextPatch: { amount: 2, approved: true },
          steps: [{ stage: 'commit', status: 'passed', durationMs: 3 }],
          note: null,
          chain: { depth: 0, rootRunId: started.id },
        }),
      );
      expect(res.run).toMatchObject({ status: 'completed', lock_version: 2 });
      const [row] = await adminSql<{ status: string; lock_version: number; completed_at: unknown; context: unknown }>(`select status, lock_version, completed_at, context from workflow_runs where id = $1`, [started.id]);
      expect(row).toMatchObject({ status: 'completed', lock_version: 2, context: { order_id: 'A-1', amount: 2, approved: true } });
      expect(row.completed_at).not.toBeNull();
      const h = (await as('alice').get(`/v1/runs/${started.id}`)).body as RunDetailDTO;
      const last = h.history[h.history.length - 1];
      expect(last).toMatchObject({ kind: 'transition', fromState: { key: 'start' }, toState: { key: 'done' }, input: null });
      expect(last.changes).toEqual({ amount: { from: 1, to: 2 }, approved: { from: null, to: true } });
      expect(last.steps).toEqual([{ stage: 'commit', status: 'passed', durationMs: 3 }]);
    });

    test('an error state fails the run; a normal state keeps it running with completed_at null', async () => {
      const wf = (await publishedStandalone('mv_normal')).workflowId;
      const started = (await start('alice', wf, { order_id: 'A-2', amount: 1 })).body as RunDTO;
      const { run, states } = await load(started.id);
      const ctx = ctxOf(SEED.users.alice);
      const base = { transition: null, kind: 'signal' as const, actor: ctx.actor, input: { x: 1 }, contextPatch: {}, steps: null, note: 'n', chain: { depth: 0, rootRunId: started.id } };
      const review = states.find((s) => s.key === 'review')!;
      const r1 = await db.withTenant(ctx, (tx) => move.applyMove(tx, { ...base, run: run as never, from: states.find((s) => s.key === 'start') as never, to: review as never }));
      expect(r1.run).toMatchObject({ status: 'running', completed_at: null, lock_version: 2 });
      const h = (await as('alice').get(`/v1/runs/${started.id}`)).body as RunDetailDTO;
      expect(h.history[h.history.length - 1]).toMatchObject({ kind: 'signal', input: { x: 1 }, note: 'n' });
      const errState = { ...review, kind: 'error' };
      const r2 = await db.withTenant(ctx, (tx) => move.applyMove(tx, { ...base, run: r1.run as never, from: review as never, to: errState as never }));
      expect(r2.run).toMatchObject({ status: 'failed', lock_version: 3 });
      expect(r2.run.completed_at).not.toBeNull();
    });

    test('hooks run in order inside the move transaction (seams for timers Task 16 and outbox Task 8)', async () => {
      const wf = (await publishedStandalone('mv_hooks')).workflowId;
      const started = (await start('alice', wf, { order_id: 'A-3', amount: 1 })).body as RunDTO;
      const { run, states } = await load(started.id);
      const ctx = ctxOf(SEED.users.alice);
      const hooks = t.app.get<RunMoveHook[]>(RUN_MOVE_HOOKS);
      expect(hooks.map((h) => h.order)).toEqual([...hooks.map((h) => h.order)].sort((a, b) => a - b)); // registry order
      const seen: number[] = [];
      const spy = (order: number): RunMoveHook => ({ order, onMove: async (_tx, m, r) => void seen.push(order * 1000 + (r.run.lock_version - m.run.lock_version)) });
      hooks.push(spy(30), spy(10), spy(20));
      try {
        await db.withTenant(ctx, (tx) =>
          move.applyMove(tx, { run: run as never, from: states[0] as never, to: states.find((s) => s.key === 'review') as never, transition: null, kind: 'transition', actor: ctx.actor, input: {}, contextPatch: {}, steps: null, note: null, chain: { depth: 0, rootRunId: started.id } }),
        );
      } finally {
        hooks.splice(hooks.length - 3, 3);
      }
      expect(seen).toEqual([10001, 20001, 30001]);
    });

    test('a stale lock_version is refused (row_changed) and writes nothing', async () => {
      const wf = (await publishedStandalone('mv_stale')).workflowId;
      const started = (await start('alice', wf, { order_id: 'A-4', amount: 1 })).body as RunDTO;
      const { run, states } = await load(started.id);
      const ctx = ctxOf(SEED.users.alice);
      const stale = { ...run, lock_version: 0 };
      await expect(
        db.withTenant(ctx, (tx) =>
          move.applyMove(tx, { run: stale as never, from: states[0] as never, to: states[1] as never, transition: null, kind: 'transition', actor: ctx.actor, input: {}, contextPatch: {}, steps: null, note: null, chain: { depth: 0, rootRunId: started.id } }),
        ),
      ).rejects.toMatchObject({ code: 'row_changed' });
      expect((await as('alice').get(`/v1/runs/${started.id}`)).body.history).toHaveLength(1);
    });

    test('a move on a cancelled or completed run is refused (run_not_running) and writes nothing', async () => {
      const wf = (await publishedStandalone('mv_ended')).workflowId;
      const ctx = ctxOf(SEED.users.alice);
      for (const end of ['cancelled', 'completed'] as const) {
        const started = (await start('alice', wf, { order_id: `E-${end}`, amount: 1 })).body as RunDTO;
        const { run, states } = await load(started.id);
        await adminSql(`update workflow_runs set status = $2, completed_at = now() where id = $1`, [started.id, end]);
        await expect(
          db.withTenant(ctx, (tx) =>
            move.applyMove(tx, { run: run as never, from: states[0] as never, to: states.find((x) => x.key === 'review') as never, transition: null, kind: 'transition', actor: ctx.actor, input: {}, contextPatch: {}, steps: null, note: null, chain: { depth: 0, rootRunId: started.id } }),
          ),
        ).rejects.toMatchObject({ code: 'run_not_running', details: { status: end } });
        const [row] = await adminSql<{ status: string; lock_version: number }>(`select status, lock_version from workflow_runs where id = $1`, [started.id]);
        expect(row).toEqual({ status: end, lock_version: run.lock_version });
        expect((await as('alice').get(`/v1/runs/${started.id}`)).body.history).toHaveLength(1);
      }
    });

    test('start and cancel push run_changed after the commit', async () => {
      const rt = t.app.get(RealtimeService);
      const spy = jest.spyOn(rt, 'notifyRun').mockResolvedValue(undefined);
      try {
        const r = (await start('alice', po, { order_id: 'N-1', amount: 1 })).body as RunDTO;
        expect(spy.mock.calls.map((c) => c.slice(0, 2))).toContainEqual([ws, r.id]);
        spy.mockClear();
        await as('alice').post(`/v1/runs/${r.id}/cancel`).send({});
        expect(spy.mock.calls.map((c) => c.slice(0, 2))).toContainEqual([ws, r.id]);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('[workflows] events, invokers and signals (Task 8)', () => {
    const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
    const emit = (stateKey: string, target: EmitterInput['target'], config: Record<string, unknown>, extra: Partial<EmitterInput> = {}): EmitterInput => ({ emitOn: 'state_enter', stateKey, target, config, ...NO_HOOKS, ...extra });
    const eventType = (w: string, key: string, schema: unknown = {}) =>
      adminSql(`insert into public.event_types (workspace_id, key, name, payload_schema) values ($1, $2, $2, $3::jsonb)`, [w, key, JSON.stringify(schema)]);
    const invoker = async (
      w: string,
      workflowId: string,
      o: { kind?: string; mode?: string; config?: Record<string, unknown>; inputMapping?: Record<string, unknown> | null; signalTransitionKey?: string | null; enabled?: boolean } = {},
    ): Promise<string> =>
      (
        await adminSql<{ id: string }>(
          `insert into public.invokers (workspace_id, workflow_id, kind, mode, config, input_mapping, signal_transition_key, enabled)
           values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8) returning id`,
          [w, workflowId, o.kind ?? 'event', o.mode ?? 'start', JSON.stringify(o.config ?? {}), o.inputMapping === undefined ? null : JSON.stringify(o.inputMapping), o.signalTransitionKey ?? null, o.enabled ?? true],
        )
      )[0].id;
    /** start → done, published, with `emitters`. */
    const simple = (w: string, key: string, emitters: EmitterInput[] = []) =>
      makeWorkflow(w, 'alice', {
        key,
        states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        emitters,
      });
    const startRun = async (wf: string, input: Record<string, unknown>): Promise<RunDTO> => {
      const r = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input });
      expect(r.status).toBe(201);
      return r.body as RunDTO;
    };
    const jobsOf = (w: string, kind?: string) =>
      adminSql<{ id: string; kind: string; status: string; dead_reason: string | null; attempts: number; last_error: string | null; depth: number; idempotency_key: string; result: Record<string, unknown> | null; root_run_id: string | null }>(
        `select id, kind, status, dead_reason, attempts, last_error, depth, idempotency_key, result, root_run_id from public.jobs where workspace_id = $1 and ($2::text is null or kind = $2) order by created_at, id`,
        [w, kind ?? null],
      );
    const stateOf = async (runId: string): Promise<string> =>
      (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;

    const move = () => t.app.get(RunMove);
    const systemCtx = (w: string): TenantContext => ({ workspaceId: w, requestId: `t8-${randomUUID()}`, actor: { kind: 'system', userId: null, roles: [], attributes: {} } });
    /** A move without a transition (Task 12 is not in yet): the run goes to `stateKey`. */
    const moveTo = (w: string, runId: string, stateKey: string, kind: 'transition' | 'signal' = 'transition') =>
      db.withWorker(w, `t8-${randomUUID()}`, async (tx) => {
        const run = (await sql<Record<string, unknown>>`select * from workflow_runs where id = ${runId}::uuid`.execute(tx)).rows[0];
        const to = (await sql<Record<string, unknown>>`select * from states where version_id = ${run.version_id as string}::uuid and key = ${stateKey}`.execute(tx)).rows[0];
        const from = (await sql<Record<string, unknown>>`select * from states where id = ${run.current_state_id as string}::uuid`.execute(tx)).rows[0];
        return move().applyMove(tx, {
          run: run as never, from: from as never, to: to as never, transition: null, kind, actor: systemCtx(w).actor, input: {}, contextPatch: {}, steps: null, note: null,
          chain: { depth: run.depth as number, rootRunId: run.root_run_id as string },
        });
      });

    /** What Task 12's pipeline will do for a signal: move the run along the transition inside one transaction, record `jobs.result`. */
    const calls: SignalFireRequest[] = [];
    const firingPipeline: SignalFireAdapter['fire'] = async (ctx, req) => {
      calls.push(req);
      return db.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => {
        const run = (await sql<Record<string, unknown>>`select * from workflow_runs where id = ${req.runId}::uuid for update`.execute(tx)).rows[0];
        const tr = (await sql<Record<string, unknown>>`select * from transitions where version_id = ${run.version_id as string}::uuid and key = ${req.transitionKey}`.execute(tx)).rows[0];
        const from = (await sql<Record<string, unknown>>`select * from states where id = ${run.current_state_id as string}::uuid`.execute(tx)).rows[0];
        const to = (await sql<Record<string, unknown>>`select * from states where id = ${tr.to_state_id as string}::uuid`.execute(tx)).rows[0];
        await move().applyMove(tx, {
          run: run as never, from: from as never, to: to as never, transition: tr as never, kind: 'signal', actor: ctx.actor, input: req.input, contextPatch: {}, steps: null, note: null, chain: req.chain,
        });
        await sql`update public.jobs set result = ${JSON.stringify({ runId: req.runId })}::jsonb where workspace_id = ${ctx.workspaceId}::uuid and id = ${req.job.id}::uuid`.execute(tx);
        return { runId: req.runId };
      });
    };
    beforeEach(() => {
      calls.length = 0;
      signalImpl = firingPipeline;
    });
    afterAll(() => {
      signalImpl = (_ctx, _req) => notAvailable();
    });

    /** purchase (correlation order_id; start → awaiting_vendor → vendor_ready) with a signal invoker on `vendor.onboarded`, and a vendor workflow that emits it. */
    const purchaseSetup = async (w: string, signalKey = 'vendor_ok') => {
      await eventType(w, 'vendor.onboarded');
      const purchase = await makeWorkflow(w, 'alice', {
        key: 'purchase',
        states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'awaiting_vendor', name: 'Awaiting vendor', kind: 'normal' }, { key: 'vendor_ready', name: 'Vendor ready', kind: 'final' }],
        transitions: [
          { key: 'to_await', name: 'Await', fromStateKey: 'start', toStateKey: 'awaiting_vendor' },
          { key: 'vendor_ok', name: 'Vendor ok', fromStateKey: 'awaiting_vendor', toStateKey: 'vendor_ready' },
        ],
      });
      expect((await as('alice').patch(`/v1/workflows/${purchase.workflowId}`).send({ correlationPath: 'order_id' })).status).toBe(200);
      const vendor = await simple(w, 'vendor', [emit('start', 'event', { eventType: 'vendor.onboarded' }, { payloadMapping: { order_id: '$.run.context.order_id', transition: 'to_await' } })]);
      const inv = await invoker(w, purchase.workflowId, {
        kind: 'event', mode: 'signal', config: { eventType: 'vendor.onboarded', correlationPath: 'order_id' }, signalTransitionKey: signalKey, inputMapping: { order_id: '$.payload.order_id' },
      });
      const waiting = async (orderId: unknown): Promise<RunDTO> => {
        const r = await startRun(purchase.workflowId, { order_id: orderId });
        await moveTo(w, r.id, 'awaiting_vendor');
        return r;
      };
      return { purchase, vendor, inv, waiting, onboard: (orderId: unknown) => startRun(vendor.workflowId, { order_id: orderId }) };
    };

    test('event fan-out starts one run per subscribed invoker, once', async () => {
      const w = (await makeWorkspace('alice')).id;
      await eventType(w, 'po.paid');
      const src = await simple(w, 'src', [emit('start', 'event', { eventType: 'po.paid' }, { payloadMapping: { order_id: '$.run.context.order_id' } })]);
      const c1 = await simple(w, 'c1');
      const c2 = await simple(w, 'c2');
      const c3 = await simple(w, 'c3');
      const i1 = await invoker(w, c1.workflowId, { config: { eventType: 'po.paid' }, inputMapping: { order_id: '$.payload.order_id' } });
      const i2 = await invoker(w, c2.workflowId, { config: { eventType: 'po.paid' } }); // {} / null mapping: the payload is the input
      await invoker(w, c3.workflowId, { config: { eventType: 'po.paid' }, enabled: false });
      await invoker(w, c3.workflowId, { config: { eventType: 'something.else' } });
      const run = await startRun(src.workflowId, { order_id: 'F-1' });

      const events = await adminSql<{ id: string; source: string; type: string; run_id: string; root_run_id: string; depth: number; payload: unknown; emitter_id: string }>(`select * from events where workspace_id = $1`, [w]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ source: 'emitter', type: 'po.paid', run_id: run.id, root_run_id: run.id, depth: 1, payload: { order_id: 'F-1' } });
      const jobs = await jobsOf(w);
      expect(jobs.map((j) => j.idempotency_key).sort()).toEqual([`${events[0].id}:${i1}`, `${events[0].id}:${i2}`].sort());
      expect(jobs.every((j) => j.kind === 'invoke' && j.depth === 1 && j.root_run_id === run.id)).toBe(true);

      await drainQueue('wb_jobs');
      await drainQueue('wb_jobs');
      const kids = await adminSql<{ workflow_id: string; parent_run_id: string; root_run_id: string; depth: number; context: unknown }>(
        `select workflow_id, parent_run_id, root_run_id, depth, context from workflow_runs where workspace_id = $1 and parent_run_id is not null order by workflow_id`,
        [w],
      );
      expect(kids).toHaveLength(2);
      for (const k of kids) expect(k).toMatchObject({ parent_run_id: run.id, root_run_id: run.id, depth: 1, context: { order_id: 'F-1' } });
      expect(kids.map((k) => k.workflow_id).sort()).toEqual([c1.workflowId, c2.workflowId].sort());
      const done = await jobsOf(w);
      expect(done.map((j) => j.status)).toEqual(['done', 'done']);
      for (const j of done) expect(typeof j.result?.runId).toBe('string'); // the runner overwrites jobs.result on success: it must carry the run
      // re-queueing the same event's jobs (same keys) neither adds jobs nor runs
      await drainQueue('wb_jobs');
      expect((await adminSql(`select 1 from workflow_runs where workspace_id = $1`, [w])).length).toBe(3);
      expect((await jobsOf(w)).length).toBe(2);
    });

    test('an invoker-target emitter queues <event>:<invoker>; a disabled or missing invoker is a permanent failure', async () => {
      const w = (await makeWorkspace('alice')).id;
      const child = await simple(w, 'child');
      const ok = await invoker(w, child.workflowId, { kind: 'manual', inputMapping: { from: '$.payload.order_id' } });
      const off = await invoker(w, child.workflowId, { kind: 'manual', enabled: false });
      const gone = randomUUID();
      const src = await simple(w, 'src', [
        emit('start', 'invoker', { invokerId: ok }, { payloadMapping: { order_id: '$.run.context.order_id' } }),
        emit('start', 'invoker', { invokerId: off }),
        emit('start', 'invoker', { invokerId: gone }),
      ]);
      const run = await startRun(src.workflowId, { order_id: 'X-1' });
      const evs = await adminSql<{ id: string; type: string }>(`select id, type from events where workspace_id = $1`, [w]);
      expect(evs).toHaveLength(3); // one event per emitter (type = the target for a non-event target)
      expect(evs.every((e) => e.type === 'invoker')).toBe(true);
      const keys = (await jobsOf(w)).map((j) => j.idempotency_key);
      expect(evs.map((e) => `${e.id}:${ok}`).filter((k) => keys.includes(k))).toHaveLength(1);
      await drainQueue('wb_jobs');
      const byKey = Object.fromEntries((await jobsOf(w)).map((j) => [j.idempotency_key.split(':')[1], j]));
      expect(byKey[ok]).toMatchObject({ status: 'done' });
      expect(byKey[off]).toMatchObject({ status: 'dead', dead_reason: 'dead_job', attempts: 1 }); // the runner counts the fatal failure
      expect(byKey[off].last_error).toMatch(/disabled/);
      expect(byKey[gone]).toMatchObject({ status: 'dead', attempts: 1 });
      expect(byKey[gone].last_error).toMatch(/not found/);
      const [kid] = await adminSql<{ parent_run_id: string; context: unknown }>(`select parent_run_id, context from workflow_runs where workflow_id = $1`, [child.workflowId]);
      expect(kid).toMatchObject({ parent_run_id: run.id, context: { from: 'X-1' } });
    });

    test('signal fires the waiting run by correlation key (numbers stringify as at start); no match retries with backoff', async () => {
      const w = (await makeWorkspace('alice')).id;
      const s = await purchaseSetup(w);
      const p1 = await s.waiting('PO-9');
      const p2 = await s.waiting(4711);
      const v1 = await s.onboard('PO-9');
      const v2 = await s.onboard(4711);
      await drainQueue('wb_jobs');
      expect(await stateOf(p1.id)).toBe('vendor_ready');
      expect(await stateOf(p2.id)).toBe('vendor_ready');
      expect(calls.map((c) => [c.runId, c.transitionKey]).sort()).toEqual([[p1.id, 'vendor_ok'], [p2.id, 'vendor_ok']].sort());
      // the inbound chain is the job's; the signal's own move then counts one deeper
      expect(calls.find((c) => c.runId === p1.id)).toMatchObject({ input: { order_id: 'PO-9' }, chain: { depth: 1, rootRunId: v1.id } });
      expect(calls.find((c) => c.runId === p2.id)?.chain.rootRunId).toBe(v2.id);
      const h = (await as('alice').get(`/v1/runs/${p1.id}`)).body as RunDetailDTO;
      expect(h.history[h.history.length - 1]).toMatchObject({ kind: 'signal', toState: { key: 'vendor_ready' } });
      expect((await jobsOf(w, 'invoke')).map((j) => j.status)).toEqual(['done', 'done']);
      expect((await jobsOf(w, 'invoke')).map((j) => j.result?.runId).sort()).toEqual([p1.id, p2.id].sort());

      // no waiting run with that key: the job fails and is retried with full-jitter backoff, random(0, 5 x 2^n) s. A draw under
      // a second is claimed again by the same drain, so the failure count is >= 1, not exactly 1; the bound follows it
      await s.onboard('NOPE');
      const before = calls.length;
      await drainQueue('wb_jobs');
      const [failed] = (await jobsOf(w, 'invoke')).filter((j) => j.last_error !== null);
      expect(failed.status).toBe('failed');
      expect(failed.attempts).toBeGreaterThanOrEqual(1);
      expect(failed.last_error).toBe('No running run with correlation key "NOPE".');
      const [{ secs }] = await adminSql<{ secs: number }>(`select extract(epoch from run_after - now())::float8 secs from public.jobs where id = $1`, [failed.id]);
      expect(secs).toBeLessThanOrEqual(5 * 2 ** failed.attempts);
      expect(calls.length).toBe(before);
      // the run turns up; the retry finds it
      const p3 = await s.waiting('NOPE');
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await stateOf(p3.id)).toBe('vendor_ready');
      expect((await jobsOf(w, 'invoke')).find((j) => j.id === failed.id)).toMatchObject({ status: 'done', attempts: failed.attempts });
    });

    test('a signal only fires the invoker\'s configured transition, only from the state it is available in, only on that workflow\'s newest running run', async () => {
      const w = (await makeWorkspace('alice')).id;
      const s = await purchaseSetup(w);
      // a run that has not reached awaiting_vendor yet: vendor_ok is not available from `start` → retryable, port not called
      const early = await startRun(s.purchase.workflowId, { order_id: 'E-1' });
      await s.onboard('E-1');
      await drainQueue('wb_jobs');
      expect(calls).toHaveLength(0);
      expect(await stateOf(early.id)).toBe('start');
      const [j] = await jobsOf(w, 'invoke');
      expect(j.status).toBe('failed'); // (a zero-second backoff draw is claimed again by the same drain: attempts >= 1)
      expect(j.attempts).toBeGreaterThanOrEqual(1);
      expect(j.last_error).toMatch(/vendor_ok.*not available from state 'start'/);
      // the backoff is full jitter, random(0, 5 x 2^n) s (no injectable random seam: the runner owns it), so only the upper bound is fixed
      const [{ wait }] = await adminSql<{ wait: number }>(`select extract(epoch from run_after - now())::float8 wait from public.jobs where id = $1`, [j.id]);
      expect(wait).toBeLessThanOrEqual(5 * 2 ** j.attempts);
      // once it is in awaiting_vendor the same job fires; the payload's `transition: 'to_await'` chose nothing
      await moveTo(w, early.id, 'awaiting_vendor');
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(calls.map((c) => c.transitionKey)).toEqual(['vendor_ok']);
      expect(await stateOf(early.id)).toBe('vendor_ready');

      // a run of ANOTHER workflow with the same key is never signalled; a finished run is not "running"
      const other = await simple(w, 'lookalike');
      const lookalike = await startRun(other.workflowId, { order_id: 'L-1' });
      await adminSql(`update workflow_runs set correlation_key = 'L-1' where id = $1`, [lookalike.id]);
      const done = await s.waiting('L-1');
      await adminSql(`update workflow_runs set status = 'cancelled', completed_at = now() where id = $1`, [done.id]);
      calls.length = 0;
      await s.onboard('L-1');
      await drainQueue('wb_jobs');
      expect(calls).toHaveLength(0);
      expect(await stateOf(lookalike.id)).toBe('start');
      // two running runs with one key: the newest gets the signal
      const older = await s.waiting('L-1');
      const newer = await s.waiting('L-1');
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(calls.map((c) => c.runId)).toEqual([newer.id]);
      expect(await stateOf(newer.id)).toBe('vendor_ready');
      expect(await stateOf(older.id)).toBe('awaiting_vendor');
    });

    test('a signal invoker with no transition key, or one naming a transition the workflow lacks: the job dies at once', async () => {
      const w = (await makeWorkspace('alice')).id;
      const s = await purchaseSetup(w, 'no_such_transition');
      await s.waiting('D-1');
      await s.onboard('D-1');
      await drainQueue('wb_jobs');
      await adminSql(`update public.invokers set signal_transition_key = null where id = $1`, [s.inv]);
      await s.onboard('D-2');
      await drainQueue('wb_jobs');
      const dead = await jobsOf(w, 'invoke');
      expect(dead.map((j) => [j.status, j.attempts])).toEqual([['dead', 1], ['dead', 1]]);
      expect(dead[0].last_error).toMatch(/no_such_transition/);
      expect(dead[1].last_error).toMatch(/signal_transition_key/);
      expect(calls).toHaveLength(0);
    });

    test('a redelivered signal whose pipeline commit already recorded jobs.result does not fire again', async () => {
      const w = (await makeWorkspace('alice')).id;
      const s = await purchaseSetup(w);
      await s.waiting('R-1');
      await s.onboard('R-1');
      const [job] = await jobsOf(w, 'invoke');
      await adminSql(`update public.jobs set result = $2::jsonb where id = $1`, [job.id, JSON.stringify({ runId: randomUUID() })]);
      await drainQueue('wb_jobs');
      expect(calls).toHaveLength(0);
      expect((await jobsOf(w, 'invoke'))[0].status).toBe('done');
    });

    // Task 12: the same signals through the real `SignalFireAdapter` over `PipelineService.fire` (no fake pipeline).
    describe('signals through the real pipeline (SignalFireAdapter)', () => {
      beforeEach(() => {
        signalImpl = realSignalFire;
      });
      afterEach(() => {
        pipelineHooks.afterPreCommit = undefined;
      });

      test('a match fires the invoker\'s transition as the system, records jobs.result.runId; no match retries until the run turns up', async () => {
        const w = (await makeWorkspace('alice')).id;
        const s = await purchaseSetup(w);
        const p1 = await s.waiting('PO-1');
        await s.onboard('PO-1');
        await drainQueue('wb_jobs');
        expect(await stateOf(p1.id)).toBe('vendor_ready');
        const h = (await as('alice').get(`/v1/runs/${p1.id}`)).body as RunDetailDTO;
        expect(h.status).toBe('completed');
        expect(h.history[h.history.length - 1]).toMatchObject({ kind: 'signal', actorKind: 'system', transitionKey: 'vendor_ok', input: { order_id: 'PO-1' }, toState: { key: 'vendor_ready' } });
        const [job] = await jobsOf(w, 'invoke');
        expect(job).toMatchObject({ status: 'done', result: { runId: p1.id, mode: 'signal', transitionKey: 'vendor_ok' } });

        // no waiting run with that key: the invoke job retries; when the run turns up the retry fires it
        await s.onboard('LATER');
        await drainQueue('wb_jobs');
        const failed = (await jobsOf(w, 'invoke')).find((j) => j.last_error !== null);
        expect(failed).toMatchObject({ status: 'failed', last_error: 'No running run with correlation key "LATER".' });
        const p2 = await s.waiting('LATER');
        await drainQueue('wb_jobs', { ignoreDelay: true });
        expect(await stateOf(p2.id)).toBe('vendor_ready');
        expect((await jobsOf(w, 'invoke')).find((j) => j.id === failed?.id)).toMatchObject({ status: 'done', result: { runId: p2.id } });
      });

      test('the adapter refuses a key that is not there (404), one not available from the current state (409 conflict) and a user identity; nothing moves', async () => {
        const w = (await makeWorkspace('alice')).id;
        const s = await purchaseSetup(w);
        const early = await startRun(s.purchase.workflowId, { order_id: 'S-1' }); // in `start`: vendor_ok leaves awaiting_vendor
        const req = (transitionKey: string) => ({ runId: early.id, transitionKey, input: {}, chain: { depth: 1, rootRunId: early.id }, job: { id: randomUUID(), idempotencyKey: `k:${randomUUID()}` } });
        await expect(realSignalFire(systemCtx(w), req('vendor_ok'))).rejects.toMatchObject({ code: 'conflict', status: 409 });
        await expect(realSignalFire(systemCtx(w), req('nope'))).rejects.toMatchObject({ code: 'not_found' });
        await expect(realSignalFire({ ...systemCtx(w), actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} } }, req('vendor_ok'))).rejects.toMatchObject({ code: 'internal' });
        expect(await stateOf(early.id)).toBe('start');
        // a closed run
        await moveTo(w, early.id, 'awaiting_vendor');
        await adminSql(`update workflow_runs set status = 'cancelled', completed_at = now() where id = $1`, [early.id]);
        await expect(realSignalFire(systemCtx(w), req('vendor_ok'))).rejects.toMatchObject({ code: 'run_not_running' });
      });

      test('two deliveries of one signal job racing through the commit: one move, the other replays jobs.result (FOR UPDATE on the jobs row)', async () => {
        const w = (await makeWorkspace('alice')).id;
        const s = await purchaseSetup(w);
        const p = await s.waiting('RACE-1');
        await s.onboard('RACE-1'); // queues the invoke job (not drained)
        const [job] = await jobsOf(w, 'invoke');
        const req = { runId: p.id, transitionKey: 'vendor_ok', input: {}, chain: { depth: 1, rootRunId: p.id }, job: { id: job.id, idempotencyKey: job.idempotency_key } };
        let arrived = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        pipelineHooks.afterPreCommit = async () => {
          arrived += 1;
          if (arrived === 2) release();
          if (arrived <= 2) await Promise.race([gate, new Promise((r) => setTimeout(r, 8000))]);
        };
        const out = await Promise.all([realSignalFire(systemCtx(w), req), realSignalFire(systemCtx(w), req)]);
        expect(out).toEqual([{ runId: p.id }, { runId: p.id }]);
        const moves = await adminSql(`select 1 from run_history where run_id = $1 and kind = 'signal'`, [p.id]);
        expect(moves).toHaveLength(1);
        expect((await adminSql<{ result: unknown }>(`select result from jobs where id = $1`, [job.id]))[0].result).toEqual({ runId: p.id });
        // a later delivery is answered without evaluating anything
        expect(await realSignalFire(systemCtx(w), req)).toEqual({ runId: p.id });
        expect(await adminSql(`select 1 from run_history where run_id = $1 and kind = 'signal'`, [p.id])).toHaveLength(1);
      });

      test('a signal whose checks fail stays put and fires the on_precheck_failure fallback through a fire_transition job', async () => {
        const w = (await makeWorkspace('alice')).id;
        await eventType(w, 'sync.done');
        const sync = await makeWorkflow(w, 'alice', {
          key: 'sync',
          states: [
            { key: 'start', name: 'Start', kind: 'initial' },
            { key: 'syncing', name: 'Syncing', kind: 'normal' },
            { key: 'synced', name: 'Synced', kind: 'final' },
            { key: 'sync_failed', name: 'Sync failed', kind: 'final' },
          ],
          transitions: [
            { key: 'to_sync', name: 'To sync', fromStateKey: 'start', toStateKey: 'syncing' },
            {
              key: 'sync_ok',
              name: 'Sync ok',
              fromStateKey: 'syncing',
              toStateKey: 'synced',
              checks: [{ key: 'never', label: 'never', rule: { '==': [1, 2] }, message: 'The sync result is not valid', severity: 'block' }],
              onPrecheckFailure: { fireTransition: 'sync_failed' },
            },
            { key: 'sync_failed', name: 'Sync failed', fromStateKey: 'syncing', toStateKey: 'sync_failed' },
          ],
        });
        expect((await as('alice').patch(`/v1/workflows/${sync.workflowId}`).send({ correlationPath: 'order_id' })).status).toBe(200);
        await invoker(w, sync.workflowId, { kind: 'event', mode: 'signal', config: { eventType: 'sync.done', correlationPath: 'order_id' }, signalTransitionKey: 'sync_ok', inputMapping: { order_id: '$.payload.order_id' } });
        const src = await simple(w, 'sync_src', [emit('start', 'event', { eventType: 'sync.done' }, { payloadMapping: { order_id: '$.run.context.order_id' } })]);
        const run = await startRun(sync.workflowId, { order_id: 'SY-1' });
        expect((await as('alice').post(`/v1/runs/${run.id}/transitions/to_sync`).send({ input: {} })).status).toBe(200);
        await startRun(src.workflowId, { order_id: 'SY-1' });

        await drainQueue('wb_jobs'); // the invoke job fires the signal, the checks fail: the job dies and queues the fallback, which the same drain runs
        const [invokeJob] = await jobsOf(w, 'invoke');
        expect(invokeJob).toMatchObject({ status: 'dead', last_error: expect.stringMatching(/never|not valid/) });
        const fallbacks = await jobsOf(w, 'fire_transition');
        expect(fallbacks).toHaveLength(1);
        expect(fallbacks[0].idempotency_key).toMatch(new RegExp(`^${run.id}:\\d+:fallback$`));
        await drainQueue('wb_jobs');
        expect(await stateOf(run.id)).toBe('sync_failed');
        expect((await jobsOf(w, 'fire_transition'))[0]).toMatchObject({ status: 'done', result: { runId: run.id, fired: true } });
        const h = (await as('alice').get(`/v1/runs/${run.id}`)).body as RunDetailDTO;
        expect(h.history[h.history.length - 1]).toMatchObject({ kind: 'transition', actorKind: 'system', transitionKey: 'sync_failed' });
      });
    });

    test('ping-pong between two workflows stops at max_invoke_depth and dead-letters', async () => {
      const w = (await makeWorkspace('alice')).id;
      await adminSql(`update workspaces set max_invoke_depth = 3 where id = $1`, [w]);
      await eventType(w, 'ping');
      await eventType(w, 'pong');
      const a = await simple(w, 'pa', [emit('start', 'event', { eventType: 'ping' })]);
      const b = await simple(w, 'pb', [emit('start', 'event', { eventType: 'pong' })]);
      await invoker(w, b.workflowId, { config: { eventType: 'ping' } });
      await invoker(w, a.workflowId, { config: { eventType: 'pong' } });
      const first = await startRun(a.workflowId, { n: 0 });
      await drainQueue('wb_jobs', { maxRounds: 20, ignoreDelay: true });
      const dead = await adminSql<{ depth: number; last_error: string }>(`select depth, last_error from jobs where workspace_id = $1 and status = 'dead'`, [w]);
      expect(dead).toHaveLength(1);
      expect(dead[0].depth).toBe(4);
      expect(dead[0].last_error).toMatch(/exceeds the workspace limit of 3/);
      expect(dead[0].last_error).toBe('Chain depth 4 exceeds the workspace limit of 3. Check for emitter loops.');
      const runs = await adminSql<{ depth: number; root_run_id: string }>(`select depth, root_run_id from workflow_runs where workspace_id = $1 order by depth`, [w]);
      expect(runs.map((r) => r.depth)).toEqual([0, 1, 2, 3]);
      expect(new Set(runs.map((r) => r.root_run_id))).toEqual(new Set([first.id]));
      expect((await jobsOf(w)).filter((j) => j.status === 'done')).toHaveLength(3);
    });

    test('an event payload violating the event type schema commits the transition and dead-letters its jobs', async () => {
      const w = (await makeWorkspace('alice')).id;
      await eventType(w, 'amount.set', {
        type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' } }, required: ['amount'],
      });
      const src = await simple(w, 'src', [emit('start', 'event', { eventType: 'amount.set' }, { payloadMapping: { amount: '$.run.context.amount' } })]);
      const sink = await simple(w, 'sink');
      const inv = await invoker(w, sink.workflowId, { config: { eventType: 'amount.set' } });

      const bad = await startRun(src.workflowId, { amount: 'ten' }); // the start commits
      expect(await stateOf(bad.id)).toBe('start');
      const [ev] = await adminSql<{ id: string; payload: unknown }>(`select id, payload from events where workspace_id = $1`, [w]);
      expect(ev.payload).toEqual({ amount: 'ten' });
      const [dead] = await jobsOf(w);
      expect(dead).toMatchObject({ status: 'dead', kind: 'invoke', attempts: 0, idempotency_key: `${ev.id}:${inv}` });
      expect(dead.last_error).toMatch(/^type_mismatch: .*amount/);
      await drainQueue('wb_jobs');
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [sink.workflowId])).length).toBe(0);
      // a payload that fits queues a live job
      await startRun(src.workflowId, { amount: 10 });
      await drainQueue('wb_jobs');
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [sink.workflowId])).length).toBe(1);
    });

    test('(B1) a signal + start loop keeps counting: the chain depth floors the child run and dead-letters at max_invoke_depth + 1', async () => {
      const w = (await makeWorkspace('alice')).id;
      await adminSql(`update workspaces set max_invoke_depth = 3 where id = $1`, [w]);
      await eventType(w, 'go');
      await eventType(w, 'loop');
      const looper = await makeWorkflow(w, 'alice', {
        key: 'looper',
        states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'waiting', name: 'Waiting', kind: 'normal' }, { key: 'done', name: 'Done', kind: 'final' }],
        transitions: [
          { key: 'to_wait', name: 'Wait', fromStateKey: 'start', toStateKey: 'waiting' },
          { key: 'bounce', name: 'Bounce', fromStateKey: 'waiting', toStateKey: 'waiting' },
        ],
        emitters: [{ emitOn: 'transition', transitionKey: 'bounce', target: 'event', config: { eventType: 'go' }, ...NO_HOOKS, payloadMapping: { k: '$.run.context.k' } }],
      });
      expect((await as('alice').patch(`/v1/workflows/${looper.workflowId}`).send({ correlationPath: 'k' })).status).toBe(200);
      const kid = await simple(w, 'kid', [emit('start', 'event', { eventType: 'loop' }, { payloadMapping: { k: '$.run.context.k' } })]);
      await invoker(w, kid.workflowId, { config: { eventType: 'go' }, inputMapping: { k: '$.payload.k' } });
      await invoker(w, looper.workflowId, { kind: 'event', mode: 'signal', config: { eventType: 'loop', correlationPath: 'k' }, signalTransitionKey: 'bounce', inputMapping: { k: '$.payload.k' } });
      const r = await startRun(looper.workflowId, { k: 'K' });
      await moveTo(w, r.id, 'waiting');
      await startRun(kid.workflowId, { k: 'K' }); // the spark: its start emits `loop`, the signal bounces the looper, which emits `go`, which starts another kid...
      await drainQueue('wb_jobs', { maxRounds: 40, ignoreDelay: true });
      const dead = await adminSql<{ depth: number; last_error: string }>(`select depth, last_error from jobs where workspace_id = $1 and status = 'dead'`, [w]);
      expect(dead).toHaveLength(1);
      expect(dead[0].depth).toBe(4); // limit + 1, although every start-mode child's parent (the looper) is a depth-0 run
      expect(dead[0].last_error).toMatch(/exceeds the workspace limit of 3/);
      const kids = await adminSql<{ depth: number }>(`select depth from workflow_runs where workspace_id = $1 and workflow_id = $2 order by depth`, [w, kid.workflowId]);
      expect(kids.map((k) => k.depth)).toEqual([0, 2]); // the spark, then the one child the guard let through (pre-fix it restarted at depth 1 forever)
    });

    test('(S2) a redelivered job start replays the run but still notifies', async () => {
      const w = (await makeWorkspace('alice')).id;
      const child = await simple(w, 'child');
      const inv = await invoker(w, child.workflowId, { kind: 'manual' });
      const ctx = systemCtx(w);
      const queued = await db.withWorker(w, ctx.requestId, (tx) =>
        t.app.get(EngineJobsService).queue(tx, { workspaceId: w, kind: 'invoke', idempotencyKey: `s2-${randomUUID()}`, payload: { invokerId: inv, payload: {} }, rootRunId: null, depth: 0 }),
      );
      const [{ idempotency_key: key }] = await adminSql<{ idempotency_key: string }>(`select idempotency_key from public.jobs where id = $1`, [queued.jobId]);
      const notify = jest.spyOn(move(), 'notifyAfterCommit');
      try {
        const spec = { workflowId: child.workflowId, startedBy: null, invokerId: inv, input: {}, job: { id: queued.jobId, idempotencyKey: key } };
        const first = await t.app.get(StartRunService).start(ctx, spec);
        const again = await t.app.get(StartRunService).start(ctx, spec);
        expect(again.id).toBe(first.id);
        expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [child.workflowId])).length).toBe(1);
        expect(notify.mock.calls.filter((c) => c[1] === first.id)).toHaveLength(2);
      } finally {
        notify.mockRestore();
      }
      await drainQueue('wb_jobs'); // the still-queued message replays too
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [child.workflowId])).length).toBe(1);
    });

    test('(S4a, S5) every emitter target queues exactly one job keyed <event>:<target> of its kind with max_attempts = retry.max', async () => {
      const w = (await makeWorkspace('alice')).id;
      const retry = { max: 4, backoff: 'fixed' as const, baseSeconds: 10 };
      await eventType(w, 'ev.fan');
      await makeTable(w, 'alice', 'fan_rows', [colReq('text', { key: 'a' })]);
      const kid = await simple(w, 'kid');
      const manual = await invoker(w, kid.workflowId, { kind: 'manual' });
      const sub = await invoker(w, kid.workflowId, { config: { eventType: 'ev.fan' } });
      const plain: [EmitterInput['target'], Record<string, unknown>][] = [
        ['webhook', { url: 'https://example.test/hook' }],
        ['notify', { to: { kind: 'admins' }, title: 'Hi {{payload.k}}', body: 'b' }],
        ['create_row', { table: 'fan_rows', mapping: {} }],
        ['update_row', { table: 'fan_rows', rowRef: '$.payload.k', mapping: {} }],
        ['connector', {}],
      ];
      const src = await simple(w, 'src', [
        ...plain.map(([target, config]) => emit('start', target, config, { retry, payloadMapping: { k: '$.run.context.k' } })),
        emit('start', 'event', { eventType: 'ev.fan' }, { retry }),
        emit('start', 'invoker', { invokerId: manual }, { retry }),
      ]);
      await startRun(src.workflowId, { k: 'v' });
      const events = await adminSql<{ id: string; type: string }>(`select id, type from events where workspace_id = $1`, [w]);
      const jobs = await adminSql<{ kind: string; idempotency_key: string; max_attempts: number; status: string }>(`select kind, idempotency_key, max_attempts, status from public.jobs where workspace_id = $1`, [w]);
      expect(events).toHaveLength(7);
      expect(jobs).toHaveLength(7); // one per non-fan-out target, one per subscribed / named invoker
      for (const [target] of plain) {
        const ev = events.find((e) => e.type === target);
        expect(ev).toBeDefined();
        const mine = jobs.filter((j) => j.idempotency_key === `${ev?.id}:${target}`);
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatchObject({ kind: target, max_attempts: 4, status: 'pending' });
      }
      const fan = events.find((e) => e.type === 'ev.fan');
      const named = events.find((e) => e.type === 'invoker');
      expect(jobs.filter((j) => j.kind === 'invoke').map((j) => [j.idempotency_key, j.max_attempts]).sort()).toEqual([[`${fan?.id}:${sub}`, 4], [`${named?.id}:${manual}`, 4]].sort());
    });

    test('(S4b) event fan-out never reaches an invoker of another workspace', async () => {
      const w1 = (await makeWorkspace('alice')).id;
      const w2 = (await makeWorkspace('alice')).id;
      for (const w of [w1, w2]) await eventType(w, 'po.shared');
      const src = await simple(w1, 'src', [emit('start', 'event', { eventType: 'po.shared' })]);
      const mine = await simple(w1, 'mine');
      const theirs = await simple(w2, 'theirs');
      await invoker(w1, mine.workflowId, { config: { eventType: 'po.shared' } });
      await invoker(w2, theirs.workflowId, { config: { eventType: 'po.shared' } });
      await startRun(src.workflowId, {});
      await drainQueue('wb_jobs');
      expect((await jobsOf(w1, 'invoke')).map((j) => j.status)).toEqual(['done']);
      expect(await jobsOf(w2)).toHaveLength(0);
      expect((await adminSql(`select 1 from events where workspace_id = $1`, [w2])).length).toBe(0);
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [theirs.workflowId])).length).toBe(0);
      expect((await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [mine.workflowId])).length).toBe(1);
    });

    test('an event fan-out skips invokers of archived workflows, and an event emitter without eventType records a dead job', async () => {
      const w = (await makeWorkspace('alice')).id;
      await eventType(w, 'po.arch');
      const src = await simple(w, 'src', [emit('start', 'event', { eventType: 'po.arch' }), emit('start', 'event', {})]);
      const live = await simple(w, 'live');
      const gone = await simple(w, 'gone');
      const liveInv = await invoker(w, live.workflowId, { config: { eventType: 'po.arch' } });
      await invoker(w, gone.workflowId, { config: { eventType: 'po.arch' } });
      await adminSql(`update workflows set archived_at = now() where id = $1`, [gone.workflowId]);
      await startRun(src.workflowId, {});
      const jobs = await jobsOf(w, 'invoke');
      expect(jobs).toHaveLength(2);
      const bad = jobs.find((j) => j.status === 'dead');
      expect(bad?.last_error).toMatch(/^invalid_config: .*config\.eventType/);
      expect(jobs.find((j) => j.status !== 'dead')?.idempotency_key.endsWith(`:${liveInv}`)).toBe(true);
      expect((await adminSql<{ type: string }>(`select type from events where workspace_id = $1`, [w])).map((e) => e.type).sort()).toEqual(['event', 'po.arch']); // one transaction: no reliable order
    });

    test('(S4c) one real transition into a final state fires state_exit, transition, state_enter, run_completed in that order', async () => {
      const w = (await makeWorkspace('alice')).id;
      const hook = (emitOn: EmitterInput['emitOn'], where: Partial<EmitterInput>): EmitterInput => ({
        emitOn, target: 'notify', config: { to: { kind: 'admins' }, title: emitOn }, ...NO_HOOKS, payloadMapping: { hook: emitOn }, ...where,
      });
      const wf = await simple(w, 'ordered', [
        hook('run_completed', {}),
        hook('state_enter', { stateKey: 'done' }),
        hook('transition', { transitionKey: 'finish' }),
        hook('state_exit', { stateKey: 'start' }),
      ]);
      const run = await startRun(wf.workflowId, {});
      expect(await adminSql(`select 1 from events where workspace_id = $1`, [w])).toHaveLength(0); // starting fires no hook of these
      await db.withWorker(w, `t8-${randomUUID()}`, async (tx) => {
        const r = (await sql<Record<string, unknown>>`select * from workflow_runs where id = ${run.id}::uuid for update`.execute(tx)).rows[0];
        const tr = (await sql<Record<string, unknown>>`select * from transitions where version_id = ${r.version_id as string}::uuid and key = 'finish'`.execute(tx)).rows[0];
        const from = (await sql<Record<string, unknown>>`select * from states where id = ${r.current_state_id as string}::uuid`.execute(tx)).rows[0];
        const to = (await sql<Record<string, unknown>>`select * from states where id = ${tr.to_state_id as string}::uuid`.execute(tx)).rows[0];
        await move().applyMove(tx, {
          run: r as never, from: from as never, to: to as never, transition: tr as never, kind: 'transition', actor: systemCtx(w).actor, input: {}, contextPatch: {}, steps: null, note: null,
          chain: { depth: 0, rootRunId: run.id },
        });
      });
      const evs = await adminSql<{ payload: { hook: string }; depth: number }>(`select payload, depth from events where workspace_id = $1 order by created_at, id`, [w]);
      expect(evs.map((e) => e.payload.hook)).toEqual(['state_exit', 'transition', 'state_enter', 'run_completed']);
      expect(evs.every((e) => e.depth === 1)).toBe(true);
      expect((await jobsOf(w, 'notify')).map((j) => j.status)).toEqual(['pending', 'pending', 'pending', 'pending']);
      expect(await stateOf(run.id)).toBe('done');
    });

    test('a manual retry of a type_mismatch-dead job re-validates: loosened schema runs, an unchanged one dies again', async () => {
      const w = (await makeWorkspace('alice')).id;
      const strict = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' } }, required: ['amount'] };
      await eventType(w, 'amt.retry', strict);
      const src = await simple(w, 'src', [emit('start', 'event', { eventType: 'amt.retry' }, { payloadMapping: { amount: '$.run.context.amount' } })]);
      const sink = await simple(w, 'sink');
      await invoker(w, sink.workflowId, { config: { eventType: 'amt.retry' } });
      await startRun(src.workflowId, { amount: 'ten' });
      const [dead] = await jobsOf(w, 'invoke');
      expect(dead.status).toBe('dead');
      const sinkRuns = async () => (await adminSql(`select 1 from workflow_runs where workflow_id = $1`, [sink.workflowId])).length;

      // unchanged schema: the retry runs `prepare`, which finds the mismatch again and kills the job for good
      expect((await as('alice').post(`/v1/jobs/${dead.id}/retry`)).status).toBe(200);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const [again] = await jobsOf(w, 'invoke');
      expect(again).toMatchObject({ status: 'dead', attempts: 1 });
      expect(again.last_error).toMatch(/^type_mismatch: .*amount/);
      expect(await sinkRuns()).toBe(0);

      // loosened schema: the same retry now starts the run
      await adminSql(`update public.event_types set payload_schema = '{}'::jsonb where workspace_id = $1 and key = 'amt.retry'`, [w]);
      expect((await as('alice').post(`/v1/jobs/${dead.id}/retry`)).status).toBe(200);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect((await jobsOf(w, 'invoke'))[0].status).toBe('done');
      expect(await sinkRuns()).toBe(1);
    });
  });

  describe('[workflows] emitter targets: webhook and notify (Task 9)', () => {
    let mocks: Mocks;
    let hookWs: string;
    beforeAll(async () => {
      mocks = await startMocks();
      hookWs = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    });
    afterAll(async () => {
      await mocks?.close();
    });

    const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
    const emitAtStart = (target: EmitterInput['target'], config: Record<string, unknown>, extra: Partial<EmitterInput> = {}): EmitterInput => ({ emitOn: 'state_enter', stateKey: 'start', target, config, ...NO_HOOKS, ...extra });
    let seq = 0;
    const withEmitters = async (emitters: EmitterInput[]) => {
      const wf = await makeWorkflow(hookWs, 'alice', {
        key: `t9_${++seq}`,
        states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        emitters,
      });
      await forceConfigs(wf.versionId);
      return wf;
    };
    const begin = async (wf: string, input: Record<string, unknown> = {}): Promise<RunDTO> => {
      const r = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input });
      expect(r.status).toBe(201);
      return r.body as RunDTO;
    };
    const hookJobs = (kind: string) =>
      adminSql<{ id: string; status: string; attempts: number; dead_reason: string | null; last_error: string | null; result: Record<string, unknown> | null; event_id: string | null }>(
        `select id, status, attempts, dead_reason, last_error, result, event_id from public.jobs where workspace_id = $1 and kind = $2 order by created_at, id`,
        [hookWs, kind],
      );
    const captured = async (name: string): Promise<{ headers: Record<string, string>; body: Record<string, unknown> }[]> =>
      (await fetch(`${mocks.url}/hooks/captured/${name}`)).json() as never;
    const clear = (name: string) => fetch(`${mocks.url}/hooks/captured/${name}`, { method: 'DELETE' });

    test('webhook POSTs {event_id, run_id, payload} with the configured headers and Idempotency-Key', async () => {
      await clear('po');
      const wf = await withEmitters([emitAtStart('webhook', { url: `${mocks.url}/hooks/capture/po`, headers: { 'x-demo': '1' } }, { payloadMapping: { amount: '$.run.context.amount' } })]);
      const run = await begin(wf.workflowId, { amount: 5 });
      await drainQueue('wb_jobs');
      const [hit] = await captured('po');
      expect(hit.body).toMatchObject({ run_id: run.id, payload: { amount: 5 } });
      expect(typeof hit.body.event_id).toBe('string');
      expect(hit.headers['x-demo']).toBe('1');
      expect(hit.headers['content-type']).toMatch(/application\/json/);
      const [job] = (await hookJobs('webhook')).filter((j) => j.event_id === hit.body.event_id);
      expect(hit.headers['idempotency-key']).toBe(`${hit.body.event_id}:webhook`);
      expect(job).toMatchObject({ status: 'done', attempts: 0 });
      expect(job.result).toMatchObject({ status: 200 });
      expect(job.result?.body).toContain('"ok":true');
    });

    test('a webhook to a metadata address is dead after one attempt (guard refusals are permanent)', async () => {
      const wf = await withEmitters([emitAtStart('webhook', { url: `${mocks.url}/hooks/capture/x`, __force: { url: 'http://169.254.169.254/latest/meta-data' } })]);
      const run = await begin(wf.workflowId);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const [job] = (await adminSql<{ status: string; attempts: number; dead_reason: string | null; last_error: string | null }>(
        `select status, attempts, dead_reason, last_error from public.jobs where workspace_id = $1 and kind = 'webhook' and run_id = $2`,
        [hookWs, run.id],
      ));
      expect(job.status).toBe('dead');
      expect(job.attempts).toBe(1);
      expect(job.last_error).toMatch(/blocked/i);
    });

    test('a non-2xx answer retries; a 4xx that cannot succeed is dead at once', async () => {
      await clear('flaky');
      const flaky = await withEmitters([emitAtStart('webhook', { url: `${mocks.url}/hooks/capture/flaky?fail=1` })]);
      const run = await begin(flaky.workflowId);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const hits = await captured('flaky');
      expect(hits).toHaveLength(2);
      expect(new Set(hits.map((h) => h.headers['idempotency-key'])).size).toBe(1);
      const [j] = await adminSql<{ status: string; attempts: number }>(`select status, attempts from public.jobs where run_id = $1 and kind = 'webhook'`, [run.id]);
      expect(j).toMatchObject({ status: 'done', attempts: 1 });

      // a 404 from the receiver is not retried
      const gone = await withEmitters([emitAtStart('webhook', { url: `${mocks.url}/hooks/nowhere` })]);
      const run2 = await begin(gone.workflowId);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const [d] = await adminSql<{ status: string; attempts: number; last_error: string | null }>(`select status, attempts, last_error from public.jobs where run_id = $1 and kind = 'webhook'`, [run2.id]);
      expect(d).toMatchObject({ status: 'dead', attempts: 1 });
      expect(d.last_error).toMatch(/404/);
    });

    test('a webhook without a url is dead (invalid_config)', async () => {
      const wf = await withEmitters([emitAtStart('webhook', { url: `${mocks.url}/hooks/capture/x`, __force: { headers: {} } })]);
      const run = await begin(wf.workflowId);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const [d] = await adminSql<{ status: string; attempts: number; last_error: string | null }>(`select status, attempts, last_error from public.jobs where run_id = $1 and kind = 'webhook'`, [run.id]);
      expect(d.status).toBe('dead');
      expect(d.last_error).toMatch(/invalid_config/);
    });

    test('a dead webhook runs the emitter\'s on_failure once (notify) in the dead-letter transaction; a retried one repeats the same Idempotency-Key', async () => {
      await addRole(hookWs, 'hookops', []);
      await setRoleKeys(hookWs, 'bob', ['hookops']);
      await clear('flaky2');
      const wf = await withEmitters([
        emitAtStart('webhook', { url: `${mocks.url}/hooks/capture/flaky2?fail=1` }),
        emitAtStart('webhook', { url: `${mocks.url}/hooks/nowhere` }, { onFailure: { notify: ['hookops'] } }),
      ]);
      const run = await begin(wf.workflowId);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const hits = await captured('flaky2');
      expect(hits).toHaveLength(2);
      expect(hits.map((h) => h.headers['idempotency-key'])).toEqual([`${hits[0].body.event_id}:webhook`, `${hits[0].body.event_id}:webhook`]);
      const dead = (await hookJobs('webhook')).filter((j) => j.status === 'dead');
      expect(dead.length).toBeGreaterThanOrEqual(1);
      const notes = await adminSql<{ run_id: string }>(`select run_id from public.notifications where workspace_id = $1 and user_id = $2 and kind = 'action_failed' and run_id = $3`, [hookWs, SEED.users.bob, run.id]);
      expect(notes).toHaveLength(1);
    });

    test('publish refuses a webhook without a url, a private address, and an unknown notify recipient kind (emitter_config)', async () => {
      const bad = async (target: EmitterInput['target'], config: Record<string, unknown>) => {
        const key = `t9_bad_${++seq}`;
        const created = await as('alice').post(`/v1/workspaces/${hookWs}/workflows`).send({ key, name: key });
        expect(created.status).toBe(201);
        const versionId = (created.body.versions as { id: string; status: string }[]).find((v) => v.status === 'draft')!.id;
        const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
        for (const st of graph.states) await as('alice').delete(`/v1/states/${st.id}`);
        await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send({ key: 'start', name: 'Start', kind: 'initial' });
        await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send({ key: 'done', name: 'Done', kind: 'final' });
        await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' });
        expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(emitAtStart(target, config))).status).toBe(201);
        const v = await as('alice').post(`/v1/workflow-versions/${versionId}/validate`);
        expect(v.status).toBe(200);
        return (v.body as { ok: boolean; problems: { code: string; level: string }[] });
      };
      for (const [target, config] of [['webhook', {}], ['webhook', { url: 'http://169.254.169.254/x' }], ['notify', { to: { kind: 'nobody' }, title: 'x' }], ['notify', { to: { kind: 'admins' }, title: 'x', channel: 'sms' }]] as const) {
        const report = await bad(target, { ...config });
        expect(report.ok).toBe(false);
        expect(report.problems).toContainEqual(expect.objectContaining({ level: 'error', code: 'emitter_config' }));
      }
    });

    test('notify to a user and to the starter (standalone run: no row, the link is the run); a non-member is skipped', async () => {
      const wf = await withEmitters([
        emitAtStart('notify', { to: { kind: 'user', value: SEED.users.bob }, title: 'Hello {{run.context.name}}', body: 'b' }),
        emitAtStart('notify', { to: { kind: 'starter' }, title: 'Started' }),
        emitAtStart('notify', { to: { kind: 'user', value: SEED.users.carol }, title: 'Carol' }),
        emitAtStart('notify', { to: { kind: 'user', value: SEED.users.dave }, title: 'Outsider' }),
      ]);
      const run = await begin(wf.workflowId, { name: 'X' });
      await drainQueue('wb_jobs');
      const rows = await adminSql<{ user_id: string; kind: string; title: string; body: string | null; link: string; row_id: string | null; table_id: string | null }>(
        `select user_id, kind, title, body, link, row_id, table_id from public.notifications where workspace_id = $1 and run_id = $2`,
        [hookWs, run.id],
      );
      expect(Object.fromEntries(rows.map((r) => [r.title, r.user_id]))).toEqual({ 'Hello X': SEED.users.bob, Started: SEED.users.alice, Carol: SEED.users.carol });
      for (const r of rows) expect(r).toMatchObject({ kind: 'notify', link: `/${hookWs}/runs/${run.id}`, row_id: null, table_id: null });
      expect(rows.find((r) => r.title === 'Hello X')?.body).toBe('b');
      const jobs = await hookJobs('notify');
      expect(jobs.filter((j) => j.status !== 'done')).toEqual([]);
    });

    test('notify with channel email queues one delivery per eligible recipient and writes no in-app notification; a replay queues nothing twice', async () => {
      const wf = await withEmitters([
        emitAtStart('notify', { to: { kind: 'user', value: SEED.users.bob }, title: 'Mail notice', body: 'details', channel: 'email' }),
        emitAtStart('notify', { to: { kind: 'user', value: SEED.users.dave }, title: 'Outsider', channel: 'email' }),
      ]);
      const run = await begin(wf.workflowId, { name: 'Y' });
      await drainQueue('wb_jobs');
      const deliveries = () =>
        adminSql<{ channel: string; purpose: string | null; idempotency_key: string }>(
          `select channel, purpose, idempotency_key from public.notification_deliveries where workspace_id = $1 and purpose = 'workflow.notify' order by created_at`,
          [hookWs],
        );
      const before = await deliveries();
      const mine = before.filter((d) => d.idempotency_key.endsWith(`:${SEED.users.bob}:email`));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ channel: 'email', purpose: 'workflow.notify' });
      expect(before.filter((d) => d.idempotency_key.endsWith(`:${SEED.users.dave}:email`))).toEqual([]);
      expect(await adminSql(`select 1 from public.notifications where workspace_id = $1 and run_id = $2`, [hookWs, run.id])).toHaveLength(0);

      // the same job run again (a retry) reuses the per-recipient idempotency key
      const [job] = await hookJobs('notify');
      await adminSql(`update public.jobs set status = 'pending', attempts = 0 where id = $1`, [job.id]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await deliveries()).toHaveLength(before.length);
    });
  });

  test('poVersion is the version the run is pinned to', async () => {
    const r = (await start('alice', po, { order_id: 'PIN', amount: 1 })).body as RunDTO;
    expect((await adminSql<{ version_id: string }>(`select version_id from workflow_runs where id = $1`, [r.id]))[0].version_id).toBe(poVersion);
  });
});
