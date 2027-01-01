// Track D Task 12: automatic transitions (priority, chains, the 25-hop loop guard, idempotency) and the non-interactive
// failure fallbacks (`on_precheck_failure`: action_failed notifications and the `fire_transition` job).
import type { CommitEffect, NamedCheck, RunDTO, RunDetailDTO } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { FunctionsService } from '../../src/modules/functions/functions.service';
import { NOTIFICATIONS, type NotificationPort } from '../../src/modules/engine/automation/notification.port';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';
import { PipelineService } from '../../src/modules/engine/pipeline/pipeline.service';
import { RealtimeService } from '../../src/modules/realtime/realtime.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setRoleKeys, suspend } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const check = (key: string, rule: object): NamedCheck => ({ key, label: key, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity: 'block' });
const PASS = { '==': [1, 1] };
const FAIL = { '==': [1, 2] };

describe('[engine] automatic transitions and non-interactive failures', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;

  const svc = () => t.app.get(PipelineService);
  const sys = (): TenantContext => ({ workspaceId: ws, requestId: `t12-${++n}`, actor: { kind: 'system', userId: null, roles: [], attributes: {} } });
  const start = async (workflowId: string, input: Record<string, unknown> = {}): Promise<RunDTO> => {
    const r = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input });
    expect(r.status).toBe(201);
    return r.body as RunDTO;
  };
  const detail = async (runId: string): Promise<RunDetailDTO> => (await as('alice').get(`/v1/runs/${runId}`)).body as RunDetailDTO;
  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const statusOf = async (runId: string): Promise<string> => (await adminSql<{ status: string }>(`select status from workflow_runs where id = $1`, [runId]))[0].status;
  const kindsOf = async (runId: string): Promise<string[]> => (await adminSql<{ kind: string }>(`select kind from run_history where run_id = $1 order by created_at, id`, [runId])).map((x) => x.kind);
  const setCondition = async (versionId: string, key: string, condition: unknown): Promise<void> => {
    // a published graph is locked: the condition is written with the lock trigger off, as access_hub_scope does
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      const r = await c.query(`update public.transitions set condition = $3::jsonb where version_id = $1 and key = $2 returning id`, [versionId, key, JSON.stringify(condition)]);
      await c.query('commit');
      expect(r.rows).toHaveLength(1);
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
  };
  const states = (...keys: string[]) => keys.map((key, i) => ({ key, name: key, kind: (i === 0 ? 'initial' : key.startsWith('end') || key === 'done' ? 'final' : 'normal') as 'initial' | 'normal' | 'final' }));

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'bob', ['approver']);
    await setRoleKeys(ws, 'dave', ['approver']);
    await suspend(ws, 'dave');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('automatic transitions', () => {
    test('the highest priority whose checks pass fires at start (system actor, history), lower ones and failing ones do not', async () => {
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_prio',
        states: states('start', 'end_low', 'end_high', 'end_guard'),
        transitions: [
          { key: 'low', name: 'Low', fromStateKey: 'start', toStateKey: 'end_low', isAutomatic: true, priority: 1 },
          { key: 'high', name: 'High', fromStateKey: 'start', toStateKey: 'end_high', isAutomatic: true, priority: 5 },
          { key: 'guard', name: 'Guard', fromStateKey: 'start', toStateKey: 'end_guard', isAutomatic: true, priority: 9, checks: [check('never', FAIL)] },
        ],
      });
      const run = await start(w.workflowId);
      expect(await stateOf(run.id)).toBe('end_high');
      expect(await statusOf(run.id)).toBe('completed');
      const d = await detail(run.id);
      expect(d.history.map((h) => [h.kind, h.actorKind, h.transitionKey ?? null])).toEqual([['start', 'user', null], ['transition', 'system', 'high']]);
      // a failing automatic candidate is not a failure: no notification, no job
      expect(await adminSql(`select 1 from notifications where run_id = $1`, [run.id])).toHaveLength(0);
      expect(await adminSql(`select 1 from jobs where run_id = $1`, [run.id])).toHaveLength(0);
    });

    test('run.startedByRoles: an automatic transition (system actor, no roles) sees the roles of whoever started the run', async () => {
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_starter_roles',
        states: states('start', 'end_fast', 'end_slow'),
        transitions: [
          { key: 'fast', name: 'Fast', fromStateKey: 'start', toStateKey: 'end_fast', isAutomatic: true, priority: 5, checks: [check('starter_is_approver', { in: ['approver', { var: 'run.startedByRoles' }] })] },
          { key: 'slow', name: 'Slow', fromStateKey: 'start', toStateKey: 'end_slow', priority: 1 },
        ],
      });
      expect((await as('alice').put(`/v1/workflows/${w.workflowId}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
      const asBob = await as('bob').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: {} });
      expect(asBob.status).toBe(201);
      expect(await stateOf(asBob.body.id)).toBe('end_fast');
      expect((await adminSql<{ r: string[] }>(`select started_by_roles as r from workflow_runs where id = $1`, [asBob.body.id]))[0].r).toContain('approver');
      const asCarol = await as('carol').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: {} });
      expect(asCarol.status).toBe(201);
      expect(await stateOf(asCarol.body.id)).toBe('start');
      expect((await adminSql<{ r: string[] }>(`select started_by_roles as r from workflow_runs where id = $1`, [asCarol.body.id]))[0].r).not.toContain('approver');
    });

    test('equal priorities are tried by key', async () => {
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_tie',
        states: states('start', 'end_a', 'end_z'),
        transitions: [
          { key: 'zeta', name: 'Zeta', fromStateKey: 'start', toStateKey: 'end_z', isAutomatic: true, priority: 2 },
          { key: 'alpha', name: 'Alpha', fromStateKey: 'start', toStateKey: 'end_a', isAutomatic: true, priority: 2 },
        ],
      });
      expect(await stateOf((await start(w.workflowId)).id)).toBe('end_a');
    });

    test('automatic transitions chain, and follow a user fire', async () => {
      const chain = await makeWorkflow(ws, 'alice', {
        key: 'auto_chain',
        states: states('start', 'mid', 'done'),
        transitions: [
          { key: 'a', name: 'A', fromStateKey: 'start', toStateKey: 'mid', isAutomatic: true },
          { key: 'b', name: 'B', fromStateKey: 'mid', toStateKey: 'done', isAutomatic: true },
        ],
      });
      const r = await start(chain.workflowId);
      expect(await stateOf(r.id)).toBe('done');
      expect(await kindsOf(r.id)).toEqual(['start', 'transition', 'transition']);

      const manual = await makeWorkflow(ws, 'alice', {
        key: 'manual_then_auto',
        states: states('start', 'mid', 'done'),
        transitions: [
          { key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'mid' },
          { key: 'finish', name: 'Finish', fromStateKey: 'mid', toStateKey: 'done', isAutomatic: true },
        ],
      });
      const m = await start(manual.workflowId);
      expect(await stateOf(m.id)).toBe('start');
      const fired = await as('alice').post(`/v1/runs/${m.id}/transitions/go`).send({ input: {} });
      expect(fired.status).toBe(200);
      expect(await stateOf(m.id)).toBe('done');
      expect((await detail(m.id)).history.map((h) => [h.kind, h.actorKind])).toEqual([['start', 'user'], ['transition', 'user'], ['transition', 'system']]);
    });

    test('a loop of automatic transitions fails the run after 25 hops with a history note', async () => {
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_loop',
        states: [{ key: 'a', name: 'A', kind: 'initial' }, { key: 'b', name: 'B', kind: 'normal' }, { key: 'done', name: 'Done', kind: 'final' }],
        transitions: [
          { key: 'ab', name: 'AB', fromStateKey: 'a', toStateKey: 'b', isAutomatic: true },
          { key: 'ba', name: 'BA', fromStateKey: 'b', toStateKey: 'a', isAutomatic: true },
          { key: 'exit', name: 'Exit', fromStateKey: 'a', toStateKey: 'done' },
        ],
      });
      const run = await start(w.workflowId);
      const got = (await as('alice').get(`/v1/runs/${run.id}`)).body as RunDetailDTO;
      expect(got.status).toBe('failed');
      const kinds = await kindsOf(run.id);
      expect(kinds.filter((k) => k === 'transition')).toHaveLength(25);
      const [step] = await adminSql<{ note: string; actor_kind: string }>(`select note, actor_kind from run_history where run_id = $1 and kind = 'step'`, [run.id]);
      expect(step).toEqual({ note: 'Automatic transitions looped more than 25 times.', actor_kind: 'system' });
    });

    test('a run resting after exactly 25 hops whose only automatic candidate is refused by its own rule check just stops (S6)', async () => {
      const keys = Array.from({ length: 26 }, (_, i) => `s${i}`);
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_rest25',
        states: [...keys.map((key, i) => ({ key, name: key, kind: (i === 0 ? 'initial' : 'normal') as 'initial' | 'normal' })), { key: 'done', name: 'Done', kind: 'final' as const }],
        transitions: [
          ...keys.slice(0, 25).map((k, i) => ({ key: `hop${i}`, name: k, fromStateKey: k, toStateKey: keys[i + 1], isAutomatic: true })),
          { key: 'never', name: 'Never', fromStateKey: 's25', toStateKey: 'done', isAutomatic: true, checks: [check('nope', FAIL)] },
          { key: 'manual_exit', name: 'Exit', fromStateKey: 's25', toStateKey: 'done' },
        ],
      });
      const run = await start(w.workflowId);
      expect(await stateOf(run.id)).toBe('s25');
      expect(await statusOf(run.id)).toBe('running');
      expect((await kindsOf(run.id)).filter((k) => k === 'transition')).toHaveLength(25);
    }, 30000);

    test('a run resting after exactly 25 hops whose only automatic candidate has a FALSE condition just stops (#966), not failed as a loop', async () => {
      const keys = Array.from({ length: 26 }, (_, i) => `c${i}`);
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_rest25_cond',
        states: [...keys.map((key, i) => ({ key, name: key, kind: (i === 0 ? 'initial' : 'normal') as 'initial' | 'normal' })), { key: 'done', name: 'Done', kind: 'final' as const }],
        transitions: [
          ...keys.slice(0, 25).map((k, i) => ({ key: `hop${i}`, name: k, fromStateKey: k, toStateKey: keys[i + 1], isAutomatic: true })),
          { key: 'never', name: 'Never', fromStateKey: 'c25', toStateKey: 'done', isAutomatic: true },
          { key: 'manual_exit', name: 'Exit', fromStateKey: 'c25', toStateKey: 'done' },
        ],
      });
      await setCondition(w.versionId, 'never', { '==': [1, 2] }); // the transition API has no condition field: it is the access API's (PUT /v1/transitions/:id/access)
      const run = await start(w.workflowId);
      expect(await stateOf(run.id)).toBe('c25');
      expect(await statusOf(run.id)).toBe('running');
      expect(await adminSql(`select 1 from run_history where run_id = $1 and kind = 'step'`, [run.id])).toHaveLength(0);
    }, 30000);

    test('two automatic exits of one state: the condition picks, and a malformed condition on the first does not stop the second (#966)', async () => {
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_cond_pick',
        states: states('start', 'end_a', 'end_b', 'end_c'),
        transitions: [
          { key: 'bad', name: 'Bad', fromStateKey: 'start', toStateKey: 'end_a', isAutomatic: true, priority: 9 },
          { key: 'no', name: 'No', fromStateKey: 'start', toStateKey: 'end_c', isAutomatic: true, priority: 5 },
          { key: 'yes', name: 'Yes', fromStateKey: 'start', toStateKey: 'end_b', isAutomatic: true, priority: 1 },
        ],
      });
      await setCondition(w.versionId, 'bad', { foo: [1] });
      await setCondition(w.versionId, 'no', { '==': [1, 2] });
      await setCondition(w.versionId, 'yes', { '==': [1, 1] });
      const run = await start(w.workflowId);
      expect(await stateOf(run.id)).toBe('end_b');
    });

    test('automatic firing is idempotent: concurrent and repeated runs move the run once', async () => {
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_gated',
        states: states('start', 'done'),
        transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', isAutomatic: true, checks: [check('open', { '==': [{ var: 'run.context.go' }, true] })] }],
      });
      const run = await start(w.workflowId, { go: false });
      expect(await stateOf(run.id)).toBe('start');
      await adminSql(`update workflow_runs set context = '{"go": true}'::jsonb where id = $1`, [run.id]);
      await Promise.all([svc().runAutomatic(sys(), run.id), svc().runAutomatic(sys(), run.id), svc().runAutomatic(sys(), run.id)]);
      await svc().runAutomatic(sys(), run.id); // a replay after the fact
      expect(await stateOf(run.id)).toBe('done');
      expect(await kindsOf(run.id)).toEqual(['start', 'transition']);
    });

    test('a job replay of a start re-drives the automatic transitions without repeating them', async () => {
      const w = await makeWorkflow(ws, 'alice', {
        key: 'auto_replay',
        states: states('start', 'done'),
        transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', isAutomatic: true }],
      });
      const run = await start(w.workflowId);
      const startSvc = t.app.get((await import('../../src/modules/engine/pipeline/start-run.service')).StartRunService);
      await startSvc.runAutomaticTransitions(sys(), run);
      await startSvc.runAutomaticTransitions(sys(), run);
      expect(await kindsOf(run.id)).toEqual(['start', 'transition']);
    });
  });

  describe('non-interactive failures (on_precheck_failure)', () => {
    const notesOf = (runId: string) => adminSql<{ user_id: string; kind: string; title: string; body: string; link: string }>(`select user_id, kind, title, body, link from notifications where run_id = $1 order by created_at`, [runId]);
    const jobsOf = (runId: string) => adminSql<{ kind: string; idempotency_key: string; payload: Record<string, unknown>; status: string; result: Record<string, unknown> | null }>(`select kind, idempotency_key, payload, status, result from jobs where run_id = $1`, [runId]);
    const failFunction = (code: string, message: string) =>
      jest.spyOn(t.app.get(FunctionsService), 'invoke').mockResolvedValue({ ok: false, error: { code, message } } as never);

    let wf: string;
    let fnRef: { functionId: string; versionId: string | null; bindings: never[] };
    const syncRun = async (): Promise<string> => {
      const r = await start(wf);
      expect((await as('alice').post(`/v1/runs/${r.id}/transitions/to_sync`).send({ input: {} })).status).toBe(200);
      return r.id;
    };
    const lockOf = async (runId: string): Promise<number> => (await adminSql<{ lock_version: number }>(`select lock_version from workflow_runs where id = $1`, [runId]))[0].lock_version;
    const signal = (runId: string, key: string) => svc().fire(sys(), runId, key, { input: {} }, { trigger: 'signal', grantedKey: key });

    beforeAll(async () => {
      const obj = { type: 'object', 'x-wb-type': 'object' } as const;
      const fn = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'const_fn', name: 'const' })).body as { id: string };
      const draft = (await as('alice').post(`/v1/functions/${fn.id}/draft`)).body as { id: string };
      expect((await as('alice').put(`/v1/function-versions/${draft.id}`).send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({ score: 1 })', tests: [{ name: 't', input: {}, expect: { score: 1 } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${draft.id}/publish`)).status).toBe(200);
      fnRef = { functionId: fn.id, versionId: null, bindings: [] };
      const w = await makeWorkflow(ws, 'alice', {
        key: 'sync_wf',
        states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'syncing', name: 'Syncing', kind: 'normal' }, { key: 'synced', name: 'Synced', kind: 'final' }, { key: 'sync_failed', name: 'Sync failed', kind: 'final' }],
        transitions: [
          { key: 'to_sync', name: 'To sync', fromStateKey: 'start', toStateKey: 'syncing' },
          {
            key: 'finish_sync',
            name: 'Finish sync',
            fromStateKey: 'syncing',
            toStateKey: 'synced',
            checks: [check('never', FAIL)],
            onPrecheckFailure: { notify: ['approver'], fireTransition: 'mark_failed' },
          },
          { key: 'mark_failed', name: 'Mark failed', fromStateKey: 'syncing', toStateKey: 'sync_failed' },
          { key: 'quiet', name: 'Quiet', fromStateKey: 'syncing', toStateKey: 'synced', checks: [check('never', FAIL)] },
          {
            key: 'scored',
            name: 'Scored',
            fromStateKey: 'syncing',
            toStateKey: 'synced',
            transforms: [{ key: 'risk', function: fnRef, map: { score: { run: 'score' } } }],
            onPrecheckFailure: { notify: ['approver'], fireTransition: 'mark_failed' },
          },
        ],
      });
      wf = w.workflowId;
    });

    test('a signal whose checks fail stays, notifies the role holders once, and queues the fallback (idempotent per lock_version)', async () => {
      const run = await syncRun();
      const lock = await lockOf(run);
      const push = jest.spyOn(t.app.get(RealtimeService), 'notifyUser');
      try {
        await expect(signal(run, 'finish_sync')).rejects.toMatchObject({ code: 'checks_failed' });
        // the same failing signal delivered again (a retry): no second job
        await expect(signal(run, 'finish_sync')).rejects.toMatchObject({ code: 'checks_failed' });
        expect(await stateOf(run)).toBe('syncing');
        expect(await lockOf(run)).toBe(lock);

        // recipients: active members holding the role key (bob); not carol (no role), not dave (suspended); nobody else
        const approvers = (await adminSql<{ user_id: string }>(`select user_id from workspace_members where workspace_id = $1 and role_keys @> '{approver}' and status = 'active'`, [ws])).map((x) => x.user_id);
        expect(approvers).toHaveLength(1);
        const notes = await notesOf(run);
        // exactly one notification per role holder: the second delivery of the same failing signal notifies nobody again
        expect(notes).toHaveLength(approvers.length);
        expect(notes.every((x) => x.kind === 'action_failed')).toBe(true);
        expect(notes.map((x) => x.user_id)).toEqual(approvers);
        // a fixed text: the failing check's own message ('never failed') is not in it
        expect(notes[0]).toMatchObject({ title: 'Finish sync could not run', body: '"Finish sync" could not run (checks_failed). Open the run for details.', link: `/${ws}/runs/${run}` });
        expect(push).toHaveBeenCalledTimes(1); // one coalesced push, once
      } finally {
        push.mockRestore();
      }
      const jobs = await adminSql<{ kind: string; idempotency_key: string; payload: unknown; status: string }>(`select kind, idempotency_key, payload, status from jobs where run_id = $1`, [run]);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ kind: 'fire_transition', idempotency_key: `${run}:${lock}:fallback`, payload: { runId: run, key: 'mark_failed', trigger: 'fallback', input: {}, lockVersion: lock, failedTransition: 'finish_sync', failureCode: 'checks_failed' } });

      // the fire_transition job fires the fallback: the run ends `sync_failed`
      await drainQueue('wb_jobs');
      expect(await stateOf(run)).toBe('sync_failed');
      expect(await statusOf(run)).toBe('completed');
      const [job] = await adminSql<{ status: string; result: unknown }>(`select status, result from jobs where run_id = $1`, [run]);
      expect(job).toMatchObject({ status: 'done', result: { runId: run, fired: true } });

      // the move says it was the system's configured fallback, and names the transition that failed (never a message)
      const [move] = await adminSql<{ kind: string; transition_key: string | null; steps: { stage: string; key?: string; message?: string; detail?: Record<string, unknown> }[] }>(
        `select kind, transition_key, steps from run_history where run_id = $1 and transition_key = 'mark_failed'`,
        [run],
      );
      expect(move).toMatchObject({ kind: 'transition' });
      const step = move.steps.find((x) => x.stage === 'access' && x.key === 'fallback');
      expect(step?.detail).toEqual({ via: 'fallback', failedTransition: 'finish_sync' });
      expect(step?.message).toBe('Fired by the system as the configured fallback of finish_sync (checks_failed)');
      const audits = await adminSql<{ actor_id: string | null; data: Record<string, unknown> }>(`select actor_id, data from audit_log where action = 'run.fallback_fire' and target_id = $1`, [run]);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.actor_id).toBeNull(); // the system moved the run, no person
      expect(audits[0]!.data).toMatchObject({ transition: 'mark_failed', failedTransition: 'finish_sync', failureCode: 'checks_failed', via: 'fallback' });
      expect(JSON.stringify(audits[0]!.data)).not.toContain('never failed');
    });

    test('a user (interactive) failure is a 422 and nothing else: no notification, no job', async () => {
      const run = await syncRun();
      const r = await as('alice').post(`/v1/runs/${run}/transitions/finish_sync`).send({ input: {} });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('checks_failed');
      expect(await adminSql(`select 1 from notifications where run_id = $1`, [run])).toHaveLength(0);
      expect(await adminSql(`select 1 from jobs where run_id = $1`, [run])).toHaveLength(0);
    });

    test('a transition without on_precheck_failure just fails; the fire_transition job of a run that moved on is a no-op', async () => {
      const run = await syncRun();
      await expect(signal(run, 'quiet')).rejects.toMatchObject({ code: 'checks_failed' });
      expect(await adminSql(`select 1 from jobs where run_id = $1`, [run])).toHaveLength(0);
      // a fallback job for a key that is no longer available (the run moved) completes without failing
      const moved = await syncRun();
      await signal(moved, 'finish_sync').catch(() => undefined);
      expect((await as('alice').post(`/v1/runs/${moved}/transitions/mark_failed`).send({ input: {} })).status).toBe(200);
      await drainQueue('wb_jobs');
      const [job] = await adminSql<{ status: string; result: { fired?: boolean; skipped?: string } }>(`select status, result from jobs where run_id = $1`, [moved]);
      expect(job.status).toBe('done');
      expect(job.result).toMatchObject({ fired: false });
      expect(['conflict', 'run_not_running']).toContain(job.result.skipped);
    });
    test('a hostile function message never reaches the notification (fixed text with the code only)', async () => {
      const run = await syncRun();
      const spy = failFunction('function_error', 'HOSTILE secret=hunter2 <script>alert(1)</script>');
      try {
        await expect(signal(run, 'scored')).rejects.toMatchObject({ code: 'function_error' });
      } finally {
        spy.mockRestore();
      }
      const notes = await notesOf(run);
      expect(notes).toHaveLength(1);
      expect(notes[0].body).toBe('"Scored" could not run (function_error). Open the run for details.');
      expect(JSON.stringify(notes)).not.toMatch(/HOSTILE|hunter2|script/);
    });

    test('a RETRYABLE failure (function_timeout) notifies and queues nothing until the job\'s final attempt', async () => {
      const run = await syncRun();
      const spy = failFunction('function_timeout', 'the function did not answer');
      try {
        await expect(signal(run, 'scored')).rejects.toMatchObject({ code: 'function_timeout' });
        await expect(signal(run, 'scored')).rejects.toMatchObject({ code: 'function_timeout' }); // the job's retry
        expect(await notesOf(run)).toHaveLength(0);
        expect(await jobsOf(run)).toHaveLength(0);
        // the last attempt applies it, once
        await expect(svc().fire(sys(), run, 'scored', { input: {} }, { trigger: 'signal', grantedKey: 'scored', finalAttempt: true })).rejects.toMatchObject({ code: 'function_timeout' });
      } finally {
        spy.mockRestore();
      }
      const notes = await notesOf(run);
      expect(notes).toHaveLength(1);
      expect(notes[0].body).toBe('"Scored" could not run (function_timeout). Open the run for details.');
      expect(await jobsOf(run)).toHaveLength(1);
    });

    test('a failed application of on_precheck_failure is not lost: the fire fails retryably, nothing is half-written, the retry applies it once', async () => {
      const run = await syncRun();
      const port = t.app.get<NotificationPort>(NOTIFICATIONS);
      const spy = jest.spyOn(port, 'create').mockRejectedValueOnce(new Error('transient write failure'));
      try {
        // not `checks_failed`: a retryable internal failure (a job-driven caller retries; the run stays where it is)
        await expect(signal(run, 'finish_sync')).rejects.toMatchObject({ code: 'internal' });
        expect(await notesOf(run)).toHaveLength(0);
        expect(await jobsOf(run)).toHaveLength(0); // the fallback job was written in the same transaction and rolled back with it
        await expect(signal(run, 'finish_sync')).rejects.toMatchObject({ code: 'checks_failed' });
      } finally {
        spy.mockRestore();
      }
      expect(await notesOf(run)).toHaveLength(1);
      const jobs = await jobsOf(run);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].kind).toBe('fire_transition');
      expect(await stateOf(run)).toBe('syncing');
    });

    test('a late fallback (the run moved since the failure) does nothing, and a payload with a key no transition grants is refused', async () => {
      const run = await syncRun();
      await expect(signal(run, 'finish_sync')).rejects.toMatchObject({ code: 'checks_failed' });
      // the run is edited elsewhere (lock_version moves) but stays in `syncing`: the fallback job of the old failure must not fire
      await adminSql(`update workflow_runs set lock_version = lock_version + 1 where id = $1`, [run]);
      await drainQueue('wb_jobs');
      const [job] = await jobsOf(run);
      expect(job).toMatchObject({ status: 'done', result: { fired: false, skipped: 'conflict' } });
      expect(await stateOf(run)).toBe('syncing');

      // pipeline-level: `quiet` is nobody's fallback, so even a correctly numbered fallback fire for it is refused
      const lock = await lockOf(run);
      await expect(svc().fire(sys(), run, 'quiet', { input: {} }, { trigger: 'fallback', grantedKey: 'quiet', expectedLockVersion: lock })).rejects.toMatchObject({ code: 'transition_role' });
      // job-level: a forged payload (wrong key) dies without firing anything; so does one without a lockVersion
      const jobs = t.app.get(EngineJobsService);
      const rec = await adminSql<{ root_run_id: string | null; depth: number }>(`select root_run_id, depth from workflow_runs where id = $1`, [run]);
      for (const [n, payload] of [['forged', { runId: run, key: 'mark_failed', input: {}, trigger: 'fallback' }], ['wrongkey', { runId: run, key: 'quiet', input: {}, trigger: 'fallback', lockVersion: lock }]] as const) {
        await t.app.get(DbService).withWorker(ws, `t12-${n}`, (tx) =>
          jobs.queue(tx, { workspaceId: ws, kind: 'fire_transition', idempotencyKey: `${run}:${n}`, payload, runId: run, rootRunId: rec[0].root_run_id ?? run, depth: rec[0].depth }),
        );
      }
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const forged = (await jobsOf(run)).filter((x) => x.idempotency_key.endsWith(':forged') || x.idempotency_key.endsWith(':wrongkey'));
      expect(forged).toHaveLength(2);
      expect(forged.every((x) => x.status !== 'done')).toBe(true);
      expect(await stateOf(run)).toBe('syncing');
    });
  });

  describe('run.startedByRoles on an on_create run (the starter-role snapshot)', () => {
    let items: string;
    let itemsStatusCol: string;
    let makers: string;
    let makersStatusCol: string;
    const addItem = async (user: 'alice' | 'bob' | 'carol', code: string): Promise<string> => {
      const r = await as(user).post(`/v1/tables/${items}/rows`).send({ values: { code } });
      expect(r.status).toBe(201);
      return (r.body as { id: string }).id;
    };
    const runOfRow = async (rowId: string): Promise<{ id: string; roles: string[] }> => {
      const [x] = await adminSql<{ id: string; roles: string[] }>(`select id, started_by_roles as roles from workflow_runs where row_id = $1`, [rowId]);
      return { id: x.id, roles: x.roles };
    };
    const step = async (runId: string, key: string) => as('alice').post(`/v1/runs/${runId}/transitions/${key}`).send({ input: {} });

    beforeAll(async () => {
      items = (await makeTable(ws, 'alice', 'items', [colReq('text', { key: 'code' })])).id;
      makers = (await makeTable(ws, 'alice', 'makers', [colReq('text', { key: 'code' })])).id;
      await makeWorkflow(ws, 'alice', {
        key: 'starter_gate',
        states: states('start', 'mid', 'end_ok'),
        transitions: [
          { key: 'step', name: 'Step', fromStateKey: 'start', toStateKey: 'mid' },
          { key: 'finish', name: 'Finish', fromStateKey: 'mid', toStateKey: 'end_ok', isAutomatic: true, checks: [check('starter_is_approver', { in: ['approver', { var: 'run.startedByRoles' }] })] },
          { key: 'auto_approve', name: 'Auto approve', fromStateKey: 'start', toStateKey: 'end_ok', isAutomatic: true, priority: 5, checks: [check('starter_is_approver', { in: ['approver', { var: 'run.startedByRoles' }] })] },
        ],
        binding: { tableId: items, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create' },
      });
      itemsStatusCol = ((await as('alice').get(`/v1/tables/${items}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
      expect(itemsStatusCol).toBeTruthy();
      const make: CommitEffect = { key: 'mk', kind: 'create_row', table: items, values: { code: 'from-effect' } };
      await makeWorkflow(ws, 'alice', {
        key: 'item_maker',
        states: states('start', 'end_done'),
        transitions: [{ key: 'make', name: 'Make', fromStateKey: 'start', toStateKey: 'end_done', commitEffects: [make] }],
        binding: { tableId: makers, statusColumn: { key: 'stage', label: 'Stage' } },
      });
            makersStatusCol = ((await as('alice').get(`/v1/tables/${makers}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    });

    test('(a) a user-created row: auto_approve gated by run.startedByRoles passes for the starter\'s role and not for another', async () => {
      const bobRun = await runOfRow(await addItem('bob', 'a-bob'));
      expect(bobRun.roles).toContain('approver');
      expect(await stateOf(bobRun.id)).toBe('end_ok');
      const carolRun = await runOfRow(await addItem('carol', 'a-carol'));
      expect(carolRun.roles).not.toContain('approver');
      expect(await stateOf(carolRun.id)).toBe('start');
    });

    test('(b) the snapshot is not re-resolved: a later automatic transition sees the roles the starter had at the start', async () => {
      const carolRun = await runOfRow(await addItem('carol', 'b-carol'));
      await setRoleKeys(ws, 'carol', ['approver']); // carol is promoted AFTER her run started
      try {
        expect((await step(carolRun.id, 'step')).status).toBeLessThan(300);
        expect(await stateOf(carolRun.id)).toBe('mid'); // finish needs the snapshot (no approver), not carol's role now
        expect((await adminSql<{ r: string[] }>(`select started_by_roles as r from workflow_runs where id = $1`, [carolRun.id]))[0].r).not.toContain('approver');
      } finally {
        await setRoleKeys(ws, 'carol', []);
      }
    });

    test('(c) a row written by an effect (workflow actor) starts a run with no starter roles, whatever roles the firing user holds', async () => {
      await setRoleKeys(ws, 'alice', ['approver']); // the firing user holds the role; the effect still writes as the workflow
      try {
        const mk = (await as('alice').post(`/v1/tables/${makers}/rows`).send({ values: { code: 'm1' } })).body as { id: string };
        const r = await as('alice').post(`/v1/tables/${makers}/rows/${mk.id}/runs/${makersStatusCol}`).send({ input: {} });
        expect(r.status).toBe(201);
        const fired = await step((r.body as RunDTO).id, 'make');
        expect(fired.status).toBeLessThan(300);
      } finally {
        await setRoleKeys(ws, 'alice', []);
      }
      const [made] = await adminSql<{ row_id: string }>(`select row_id from workflow_runs where table_id = $1 order by created_at desc limit 1`, [items]);
      const run = await runOfRow(made.row_id);
      expect(run.roles).toEqual([]);
      expect(await stateOf(run.id)).toBe('start'); // auto_approve is refused: the starter is the workflow, not an approver
    });
  });
});
