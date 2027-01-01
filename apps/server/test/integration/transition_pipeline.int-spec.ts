// Track D Tasks 10-12: transition pipeline stages 1-3 (access, input, named checks), dryRun and available transitions, and
// (Task 12) the commit stage: `seen` comparison, the one retry, automatic transitions and the non-interactive failure fallbacks.
import { randomUUID } from 'node:crypto';
import type { EmitterInput, ExecuteResult, NamedCheck, PipelineStepResult, RunDTO, TransitionResult, TypeSchema } from '@wb/types';
import { adminClient, adminSql } from '../support/db';
import { PlatformError } from '../../src/common/errors';
import { FormsService } from '../../src/modules/forms/forms.service';
import { createTestApp, type TestApp } from '../support/app';
import { drainQueue, readQueue } from '../support/jobs';
import { redeliverAbandoned, sendToOutbox } from '../support/outbox';
import { POST_ACTION_EXECUTOR } from '../../src/modules/engine/automation/post-action-executor.port';
import { FakePostActionIntegrations, sha256Canonical } from '../support/fake-post-action-integrations';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { type Mocks, startMocks } from '../support/mocks';
import { type ExecuteCall, IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { addRole, colReq, dropCreatedWorkspaces, makeForm, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { DbService } from '../../src/db/db.service';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';
import { PipelineService } from '../../src/modules/engine/pipeline/pipeline.service';
import { defaultRunMoveHooks, RUN_MOVE_HOOKS } from '../../src/modules/engine/pipeline/run-move';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import type { PipelineContext } from '../../src/modules/engine/pipeline/pipeline-context';
import { SEED, type SeedUser } from '../support/tokens';
import { dataSchemaOf } from '../support/physical';

const num = (): TypeSchema => ({ type: 'number', 'x-wb-type': 'number' });
const bool = (): TypeSchema => ({ type: 'boolean', 'x-wb-type': 'boolean' });
const check = (key: string, rule: object, severity: 'block' | 'warn' = 'block'): NamedCheck => ({ key, label: `Label ${key}`, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity });
const PASS = { '==': [1, 1] };
const FAIL = { '==': [1, 2] };
const STAGES = ['access', 'input', 'checks', 'pre_calls', 'checks', 'transforms', 'commit', 'post_actions', 'timers'];

/** The quoted physical column (`c_<hex>`) of a table's column key, for direct SQL assertions. */
const pcol = async (tableId: string, key: string): Promise<string> => {
  const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = $2`, [tableId, key]);
  return `"${x.physical_name}"`;
};

describe('[engine] transition pipeline stages 1-3', () => {
  /** The test seam of the pipeline (`PipelineHooks`): the app's `PipelineService` finds this object. */
  const hooks: PipelineHooks = {};
  afterEach(() => {
    hooks.afterPreCommit = undefined;
    hooks.deadlineMs = undefined;
  });
  let t: TestApp;
  let ws: string;
  let wf: string;
  let version: string;
  let formVersionId: string;

  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const lockOf = async (runId: string): Promise<number> => (await adminSql<{ lock_version: number }>(`select lock_version from workflow_runs where id = $1`, [runId]))[0].lock_version;
  const historyCount = async (runId: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from run_history where run_id = $1`, [runId]))[0].n);
  const fire = (user: SeedUser, runId: string, key: string, body: Record<string, unknown> = { input: {} }) => as(user).post(`/v1/runs/${runId}/transitions/${key}`).send(body);

  /** A run started by bob and put into `review` (the transitions of the fixture leave `review`; moving runs is Task 12's pipeline). */
  const reviewRun = async (): Promise<string> => {
    const r = await as('bob').post(`/v1/workflows/${wf}/runs`).send({ input: {} });
    expect(r.status).toBe(201);
    const id = (r.body as RunDTO).id;
    await adminSql(`update workflow_runs set current_state_id = (select id from states where version_id = $2 and key = 'review') where id = $1`, [id, version]);
    return id;
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    await addRole(ws, 'observer', []);
    await setRoleKeys(ws, 'bob', ['approver']);
    await setRoleKeys(ws, 'carol', ['observer']);
    const w = await makeWorkflow(ws, 'alice', {
      key: 'pipe',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
        { key: 'rejected', name: 'Rejected', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 'approve', name: 'Approve', fromStateKey: 'review', toStateKey: 'done', checks: [check('sane', PASS)] },
        { key: 'reject', name: 'Reject', fromStateKey: 'review', toStateKey: 'rejected' },
        { key: 'sys_close', name: 'System close', fromStateKey: 'review', toStateKey: 'done', systemOnly: true },
        {
          key: 'typed',
          name: 'Typed',
          fromStateKey: 'review',
          toStateKey: 'done',
          inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { amount: num() }, required: ['amount'] },
        },
        {
          key: 'checked',
          name: 'Checked',
          fromStateKey: 'review',
          toStateKey: 'done',
          checks: [
            check('c1', { '==': [{ var: 'input.a' }, 1] }),
            check('c2', PASS),
            check('c3', { '==': [{ var: 'input.b' }, 1] }),
            check('w1', { '==': [{ var: 'input.w' }, 1] }, 'warn'),
          ],
        },
        { key: 'warned', name: 'Warned', fromStateKey: 'review', toStateKey: 'done', checks: [check('w1', FAIL, 'warn')] },
        { key: 'mapped', name: 'Mapped', fromStateKey: 'review', toStateKey: 'done', mappings: { ok: { run: 'approved' } } },
        { key: 'formed', name: 'Formed', fromStateKey: 'review', toStateKey: 'done' },
        { key: 'auto', name: 'Auto', fromStateKey: 'review', toStateKey: 'done', isAutomatic: true },
      ],
    });
    wf = w.workflowId;
    version = w.versionId;
    // access fields are written on a draft through K's route; a published graph is locked, so the fixture writes them (and the
    // pinned form of `formed`) with the lock trigger off, exactly as workflow_standalone does for its forced configs
    const form = await makeForm(ws, {
      publish: true,
      definition: {
        schema_version: 3,
        settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
        sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields: [{ key: 'amount', type: 'number', required: true }] }],
        actions: [],
      } as never,
    });
    formVersionId = form.versionId;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set allowed_roles = '{approver}' where version_id = $1`, [version]);
      // `reject` names `approve` as its fallback: the pipeline re-derives a fallback's grant from this configuration (N6)
      await c.query(`update public.transitions set on_precheck_failure = '{"fireTransition": "approve"}'::jsonb where version_id = $1 and key = 'reject'`, [version]);
      await c.query(`update public.transitions set form_id = $2, form_version_id = $3 where version_id = $1 and key = 'formed'`, [version, form.formId, form.versionId]);
      await c.query(`update public.workflow_versions set run_variables_schema = $2::jsonb where id = $1`, [
        version,
        JSON.stringify({ type: 'object', 'x-wb-type': 'object', properties: { approved: bool() } }),
      ]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    const grant = { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false };
    expect((await as('alice').put(`/v1/workflows/${wf}/access/approver`).send(grant)).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${wf}/access/observer`).send({ ...grant, canStart: false })).status).toBe(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('available transitions list only what the caller may fire (bob: approver; carol: observer; dave cannot read the run)', async () => {
    const run = await reviewRun();
    const bob = await as('bob').get(`/v1/runs/${run}/available-transitions`);
    expect(bob.status).toBe(200);
    const keys = (bob.body as { key: string }[]).map((x) => x.key).sort();
    // from `review`, roles ok; never `submit` (from `start`) and never the system_only `sys_close`
    expect(keys).toEqual(['approve', 'checked', 'formed', 'mapped', 'reject', 'typed', 'warned']);
    const approve = (bob.body as { key: string }[]).find((x) => x.key === 'approve');
    expect(approve).toEqual({ key: 'approve', name: 'Approve', toState: 'done', formVersionId: null, bulkCapable: false, optional: false, hasChecks: true, hasPreCalls: false });
    expect((bob.body as { key: string; formVersionId: string | null }[]).find((x) => x.key === 'formed')?.formVersionId).toBe(formVersionId);
    expect((bob.body as { key: string; hasChecks: boolean }[]).find((x) => x.key === 'reject')?.hasChecks).toBe(false);
    // carol reads runs but holds no allowed role; alice (owner) bypasses roles, still never sees a system_only one
    expect((await as('carol').get(`/v1/runs/${run}/available-transitions`)).body).toEqual([]);
    const alice = (await as('alice').get(`/v1/runs/${run}/available-transitions`)).body as { key: string }[];
    expect(alice.map((x) => x.key)).toContain('approve');
    expect(alice.map((x) => x.key)).not.toContain('sys_close');
    expect((await as('dave').get(`/v1/runs/${run}/available-transitions`)).status).toBe(404);
    // a closed run offers nothing
    await adminSql(`update workflow_runs set status = 'cancelled' where id = $1`, [run]);
    expect((await as('bob').get(`/v1/runs/${run}/available-transitions`)).body).toEqual([]);
  });

  test('a key not available from the current state is 409 conflict; an unknown key is 404', async () => {
    const run = await reviewRun();
    const r = await fire('bob', run, 'submit');
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'conflict', message: 'submit is not available from review' });
    expect((await fire('bob', run, 'nope')).status).toBe(404);
    expect((await fire('bob', '00000000-0000-4000-8000-000000000000', 'approve')).status).toBe(404);
    expect(await stateOf(run)).toBe('review');
  });

  test('a run that is not running is 409 run_not_running', async () => {
    const run = await reviewRun();
    expect((await as('bob').post(`/v1/runs/${run}/cancel`).send({})).status).toBe(200);
    const r = await fire('bob', run, 'approve');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('run_not_running');
  });

  test('S1: a user who cannot read the run gets the same 404 for a missing run, unknown key, unavailable key and closed run', async () => {
    const run = await reviewRun();
    const closed = await reviewRun();
    expect((await as('bob').post(`/v1/runs/${closed}/cancel`).send({})).status).toBe(200);
    // dave cannot read these runs (no workflow rights): nothing distinguishes them from a run that does not exist
    const seen = [
      await fire('dave', '00000000-0000-4000-8000-000000000000', 'approve'),
      await fire('dave', run, 'nope'),
      await fire('dave', run, 'submit'),
      await fire('dave', closed, 'approve'),
      await fire('dave', run, 'approve'),
    ];
    for (const r of seen) {
      expect(r.status).toBe(404);
      expect({ code: r.body.code, message: r.body.message }).toEqual({ code: 'not_found', message: 'Not found' });
    }
    // a reader gets the informative answers, but an unknown transition is still the plain 'Not found'
    expect((await fire('bob', run, 'nope')).body).toMatchObject({ code: 'not_found', message: 'Not found' });
  });

  test('S2: a user may hand-fire an automatic transition (their normal access applies), but it is never listed (hand_fire.int-spec covers the rest)', async () => {
    const carol = await reviewRun();
    const refused = await fire('carol', carol, 'auto');
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'transition_role' });
    const run = await reviewRun();
    expect((await fire('bob', run, 'auto', { input: {}, dryRun: true })).status).toBe(200);
    const keys = ((await as('alice').get(`/v1/runs/${run}/available-transitions`)).body as { key: string }[]).map((x) => x.key);
    expect(keys).not.toContain('auto');
    const r = await fire('bob', run, 'auto');
    expect(r.status).toBe(200);
    expect(await stateOf(run)).toBe('done');
  });

  test('N6: non-user actors: each trigger needs the right grantedKey; a user cannot name a trigger; a system actor must name one', async () => {
    const run = await reviewRun();
    const svc = t.app.get(PipelineService);
    const sys = { workspaceId: ws, requestId: 'n6', actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } };
    const usr = { workspaceId: ws, requestId: 'n6', actor: { kind: 'user' as const, userId: '00000000-0000-4000-8000-0000000000aa', roles: ['approver'], attributes: {} } };
    for (const trigger of ['signal', 'timer', 'fallback'] as const) {
      for (const grantedKey of [undefined, null, 'reject']) {
        const e = await svc.fire(sys, run, 'approve', { input: {}, dryRun: true }, { trigger, grantedKey }).catch((x: unknown) => x);
        expect(e).toMatchObject({ code: 'transition_role' });
      }
      const ok = await svc.fire(sys, run, 'approve', { input: {}, dryRun: true }, { trigger, grantedKey: 'approve' });
      expect(ok.committed).toBe(false);
    }
    // automatic: only is_automatic transitions
    await expect(svc.fire(sys, run, 'approve', { input: {}, dryRun: true }, { trigger: 'automatic' })).rejects.toMatchObject({ code: 'transition_role' });
    expect((await svc.fire(sys, run, 'auto', { input: {}, dryRun: true }, { trigger: 'automatic' })).committed).toBe(false);
    await expect(svc.fire(usr, run, 'approve', { input: {}, dryRun: true }, { trigger: 'automatic' })).rejects.toMatchObject({ code: 'internal' });
    await expect(svc.fire(sys, run, 'approve', { input: {}, dryRun: true })).rejects.toMatchObject({ code: 'internal' });
  });

  test('stage 1: carol holds no allowed role (403 transition_role); a user can never fire a system_only transition', async () => {
    const run = await reviewRun();
    const carol = await fire('carol', run, 'approve');
    expect(carol.status).toBe(403);
    expect(carol.body.code).toBe('transition_role');
    for (const user of ['bob', 'alice'] as const) {
      const r = await fire(user, run, 'sys_close');
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'transition_role', message: 'Only the system runs this transition' });
    }
    // dryRun is no way around it either
    expect((await fire('alice', run, 'sys_close', { input: {}, dryRun: true })).status).toBe(403);
    expect(await stateOf(run)).toBe('review');
  });

  test('stage 2: a pinned form answers 422 invalid_form with a field map (the real FormsService behind the forms port)', async () => {
    const run = await reviewRun();
    const forms = t.app.get(FormsService);
    expect(forms).toBeInstanceOf(FormsService);
    const spy = jest.spyOn(forms, 'validateSubmission');
    try {
      const bad = await fire('bob', run, 'formed', { input: {} });
      expect(bad.status).toBe(422);
      expect(bad.body).toMatchObject({ code: 'invalid_form', details: { errors: { amount: 'Required' } } });
      expect(spy.mock.calls[0][1]).toBe(formVersionId);
      expect(spy.mock.calls[0][3]).toMatchObject({ run: { id: run, state: 'review', status: 'running' }, actor: { roles: expect.arrayContaining(['approver']) } });
      // valid: the form's coerced values are the input (dry run shows every step passed)
      const ok = await fire('bob', run, 'formed', { input: { amount: '3' }, dryRun: true });
      expect(ok.status).toBe(200);
      expect((ok.body as TransitionResult).steps[1]).toMatchObject({ stage: 'input', status: 'passed' });
      expect(await stateOf(run)).toBe('review');
    } finally {
      spy.mockRestore();
    }
  });

  test('stage 2: input_schema is 422 type_mismatch (transition:<key> input); run variables are checked after the mappings', async () => {
    const run = await reviewRun();
    const bad = await fire('bob', run, 'typed', { input: { amount: 'lots' } });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: 'type_mismatch', details: { boundary: 'transition:typed input' } });
    expect((await fire('bob', run, 'typed', { input: {} })).status).toBe(422);
    expect((await fire('bob', run, 'typed', { input: { amount: 5 }, dryRun: true })).status).toBe(200);
    // `mapped` sends `ok` to the run variable `approved` (a boolean in the version's run_variables_schema)
    const vars = await fire('bob', run, 'mapped', { input: { ok: 'yes' } });
    expect(vars.status).toBe(422);
    expect(vars.body).toMatchObject({ code: 'type_mismatch', details: { boundary: 'workflow:pipe run variables' } });
    expect((await fire('bob', run, 'mapped', { input: { ok: true }, dryRun: true })).status).toBe(200);
  });

  test('stage 3: every blocking failure together in check order; warnings need confirmWarnings', async () => {
    const run = await reviewRun();
    const r = await fire('bob', run, 'checked', { input: {} });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('checks_failed');
    expect(r.body.details.failures.map((f: { key: string }) => f.key)).toEqual(['c1', 'c3']);
    expect(r.body.details.failures[0]).toEqual({ key: 'c1', message: 'c1 failed', severity: 'block' });
    const w = await fire('bob', run, 'warned', { input: {} });
    expect(w.status).toBe(422);
    expect(w.body).toMatchObject({ code: 'warnings_unconfirmed', details: { warnings: [{ key: 'w1', severity: 'warn' }] } });
    expect(await stateOf(run)).toBe('review');
  });

  test('dryRun runs stages 1-4b and commits nothing: state, lock_version, history and the row are untouched', async () => {
    const run = await reviewRun();
    const lock = await lockOf(run);
    const hist = await historyCount(run);
    const r = await fire('bob', run, 'approve', { input: {}, dryRun: true });
    expect(r.status).toBe(200);
    const body = r.body as TransitionResult;
    expect(body.committed).toBe(false);
    expect(body.warnings).toEqual([]);
    expect(body.run).toMatchObject({ id: run, status: 'running', state: { key: 'review' } });
    expect(body.row).toBeNull();
    expect(body.steps.map((s: PipelineStepResult) => s.stage)).toEqual(STAGES);
    expect(body.steps.map((s: PipelineStepResult) => s.status)).toEqual(['passed', 'passed', 'passed', 'skipped', 'passed', 'skipped', 'skipped', 'skipped', 'skipped']);
    expect(body.steps.every((s: PipelineStepResult) => typeof s.durationMs === 'number')).toBe(true);
    expect(await stateOf(run)).toBe('review');
    expect(await lockOf(run)).toBe(lock);
    expect(await historyCount(run)).toBe(hist);

    // a dry run reports failed and warned checks as a result (200), not as an error; the stages after a blocking failure are skipped
    const failed = (await fire('bob', run, 'checked', { input: { w: 0 }, dryRun: true })).body as TransitionResult;
    expect(failed.committed).toBe(false);
    expect(failed.steps.map((s) => s.stage)).toEqual(STAGES);
    expect(failed.steps[2]).toMatchObject({ stage: 'checks', status: 'failed', message: 'c1: c1 failed; c3: c3 failed' });
    expect(failed.steps.slice(3).every((s) => s.status === 'skipped')).toBe(true);
    const warned = (await fire('bob', run, 'warned', { input: {}, dryRun: true })).body as TransitionResult;
    expect(warned.warnings).toEqual([{ key: 'w1', message: 'w1 failed', severity: 'warn' }]);
    // the warning is on the step of the pass that found it, not repeated by the second pass: the checklist counts one item per warned step
    expect(warned.steps[2]).toMatchObject({ stage: 'checks', status: 'warned', message: 'w1: w1 failed' });
    expect(warned.steps[4]).toMatchObject({ stage: 'checks', status: 'passed' });
    expect(warned.steps.filter((s) => s.status === 'warned')).toHaveLength(1);
    // stage 1 and 2 failures of a dry run keep their 4xx
    expect((await fire('carol', run, 'approve', { input: {}, dryRun: true })).status).toBe(403);
    expect((await fire('bob', run, 'typed', { input: {}, dryRun: true })).status).toBe(422);
    expect(await stateOf(run)).toBe('review');
    expect(await lockOf(run)).toBe(lock);
  });

  test('a real fire that passes every stage commits: the run moves, one history row with the full step log, run_changed after commit', async () => {
    const run = await reviewRun();
    const lock = await lockOf(run);
    const hist = await historyCount(run);
    const r = await fire('bob', run, 'approve', { input: {}, confirmWarnings: true });
    expect(r.status).toBe(200);
    const res = r.body as TransitionResult;
    expect(res.committed).toBe(true);
    expect(res.run).toMatchObject({ id: run, status: 'completed', state: { key: 'done' } });
    expect(res.row).toBeNull();
    expect(await stateOf(run)).toBe('done');
    expect(await lockOf(run)).toBe(lock + 1);
    expect(await historyCount(run)).toBe(hist + 1);
    // the recorded step log is the whole pipeline, in order (Task 10's todo)
    const [h] = await adminSql<{ steps: PipelineStepResult[]; transition_key: string; actor_id: string; kind: string }>(
      `select steps, transition_key, actor_id, kind from run_history where run_id = $1 and kind = 'transition'`,
      [run],
    );
    expect(h).toMatchObject({ transition_key: 'approve', kind: 'transition', actor_id: SEED.users.bob });
    expect(h.steps.map((x) => x.stage)).toEqual(STAGES);
    expect(res.steps.map((x) => x.stage)).toEqual(STAGES);
    expect(h.steps.slice(0, 2).map((x) => x.status)).toEqual(['passed', 'passed']);
    expect(h.steps[6]).toMatchObject({ stage: 'commit', status: 'passed' });
    // a closed run cannot be fired again
    expect((await fire('bob', run, 'approve', { input: {}, confirmWarnings: true })).body.code).toBe('run_not_running');
  });

  test('bound run: checks see every column of the row, stage 1 reads the row', async () => {
    const table = await makeTable(ws, 'alice', 'pipe_vendors', [colReq('text', { key: 'name' }), colReq('text', { key: 'secret' })]);
    const bound = await makeWorkflow(ws, 'alice', {
      key: 'pipe_bound',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done', checks: [check('named', { '==': [{ var: 'row.name' }, 'Acme'] })] }],
      binding: { tableId: table.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const row = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'Acme', secret: 's' } });
    expect(row.status).toBe(201);
    const wfDto = (await as('alice').get(`/v1/workflows/${bound.workflowId}`)).body as { statusColumnId: string };
    const started = await as('alice').post(`/v1/tables/${table.id}/rows/${row.body.id}/runs/${wfDto.statusColumnId}`).send({ input: {} });
    expect(started.status).toBe(201);
    const run = (started.body as RunDTO).id;
    expect((await as('alice').get(`/v1/runs/${run}/available-transitions`)).body).toEqual([expect.objectContaining({ key: 'finish', toState: 'done', hasChecks: true })]);
    const r = await fire('alice', run, 'finish', { input: {}, dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body.committed).toBe(false);
    expect(r.body.row).toMatchObject({ id: row.body.id });
    expect(r.body.steps[2]).toMatchObject({ stage: 'checks', status: 'passed' });
    expect(await stateOf(run)).toBe('start');
    // bob (a member) may see the row but the transition allows no role of his: nothing is offered, and firing is refused
    expect((await as('bob').get(`/v1/runs/${run}/available-transitions`)).body).toEqual([]);
    expect((await fire('bob', run, 'finish', { input: {}, dryRun: true })).status).toBe(403);
  });

  test('B1/N5: an undeclared input key never reaches values.columns; a hidden column is absent from the caller row', async () => {
    const table = await makeTable(ws, 'alice', 'pipe_guarded', [colReq('text', { key: 'name' }), colReq('text', { key: 'locked' }), colReq('text', { key: 'secret' })]);
    const g = await makeWorkflow(ws, 'alice', {
      key: 'pipe_guarded_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        {
          key: 'save',
          name: 'Save',
          fromStateKey: 'start',
          toStateKey: 'done',
          inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { name: { type: 'string', 'x-wb-type': 'text' } } },
        },
      ],
      binding: { tableId: table.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set allowed_roles = '{approver}' where version_id = $1`, [g.versionId]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    await setGrant(ws, table.id, 'approver', ['view']);
    // levels are the highest over the caller's roles: bob is a member AND an approver
    for (const role of ['member', 'approver']) {
      await setColumnLevel(ws, table.id, 'locked', role, 'read');
      await setColumnLevel(ws, table.id, 'secret', role, 'hidden');
    }
    const row = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'Acme', locked: 'L', secret: 'S' } });
    expect(row.status).toBe(201);
    const wfDto = (await as('alice').get(`/v1/workflows/${g.workflowId}`)).body as { statusColumnId: string };
    const started = await as('alice').post(`/v1/tables/${table.id}/rows/${row.body.id}/runs/${wfDto.statusColumnId}`).send({ input: {} });
    expect(started.status).toBe(201);
    const run = (started.body as RunDTO).id;

    // N5: bob's row omits the hidden column (and still shows the read-only one)
    const dry = await fire('bob', run, 'save', { input: { name: 'x' }, dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body.row.values).not.toHaveProperty('secret');
    expect(dry.body.row.values).toMatchObject({ name: 'Acme', locked: 'L' });

    // B1: `locked` is not declared by the input schema, so it goes to the run context, never to values.columns
    let seen: PipelineContext | undefined;
    hooks.afterPreCommit = async (p) => {
      seen = p;
    };
    const r = await fire('bob', run, 'save', { input: { name: 'n', locked: 'HACK', secret: 'HACK' } });
    expect(r.status).toBe(200);
    expect(seen?.values.columns).toEqual({ name: 'n' });
    expect(seen?.values.context).toEqual({ locked: 'HACK', secret: 'HACK' });
  });

  // ------------------------------------------------------------------------------------------------ Task 11
  // Stage 4 (pre-calls) and 4b (transforms). `IntegrationsService` is Track O's real service: the pre-calls really
  // GET the mock ERP through its executor (as the workflow's service identity) and it writes the `integration_calls` rows.
  // `recordExecutor` only records the calls the stage made (call-through). The
  // cases that read what the stages produced capture the PipelineContext through `PipelineHooks.afterPreCommit`.
  describe('[engine] pre-transition API checks and transforms', () => {
    let mocks: Mocks;
    let tableId: string;
    let wfId: string;
    let statusColumnId: string;
    let fnRef: { functionId: string; versionId: string | null; bindings: never[] };
    let fakeCalls: ExecuteCall[];
    let spies: jest.SpyInstance[] = [];
    const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object' };
    const text = (): TypeSchema => ({ type: 'string', 'x-wb-type': 'text' });
    const credit = (over: Record<string, unknown> = {}) => ({
      key: 'credit',
      operation: 'erp.credit',
      inputs: { vendor: '{{row.vendor}}' },
      map: { limit: '$.body.limit' },
      pass: { '==': [{ var: 'body.ok' }, true] },
      message: 'Credit check failed',
      timeoutMs: 2000,
      maxAgeMinutes: 10,
      ...over,
    });

    /** Records every `execute` call of the stage and lets the real IntegrationsService run it. */
    const recordExecutor = (): void => {
      const port = t.app.get(IntegrationsService);
      expect(port).toBeInstanceOf(IntegrationsService);
      const real = port.execute.bind(port);
      spies.push(
        jest.spyOn(port, 'execute').mockImplementation(async (ctx, call) => {
          fakeCalls.push(call);
          return real(ctx, call);
        }),
      );
    };
    /** Hands back what the stages of a real fire produced (the commit that follows is real; `afterEach` removes the hook). */
    const captureCommit = (): { seen: () => PipelineContext | undefined } => {
      let seen: PipelineContext | undefined;
      hooks.afterPreCommit = async (p) => {
        seen = p;
      };
      return { seen: () => seen };
    };
    const newRun = async (vendor: string, amount: number): Promise<string> => {
      const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { vendor, amount } });
      expect(row.status).toBe(201);
      const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
      expect(started.status).toBe(201);
      return (started.body as RunDTO).id;
    };
    const physical = async (tableId: string): Promise<string> => {
      const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
      return `${dataSchemaOf(ws)}."${x.physical_name}"`;
    };
    const ledger = (runId: string) => adminSql<{ id: string; context: string; ok: boolean; operation_key: string }>(`select id, context, ok, operation_key from integration_calls where run_id = $1 order by created_at`, [runId]);
    const stepsOf = (r: { body: unknown }): PipelineStepResult[] => (r.body as TransitionResult).steps;

    beforeAll(async () => {
      mocks = await startMocks();
      fakeCalls = [];
      const [c] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'erp', 'ERP', $2) returning id`, [ws, mocks.url]);
      const outSchema = { type: 'object', 'x-wb-type': 'object', properties: { vendor: text(), limit: num(), ok: bool() } };
      const inSchema = { type: 'object', 'x-wb-type': 'object', properties: { vendor: text() }, required: ['vendor'] };
      for (const [key, input, output, readOnly, query] of [
        ['credit', inSchema, outSchema, true, { vendor: '{{inputs.vendor}}' }],
        ['slow', {}, {}, true, { ms: '{{inputs.ms}}' }],
        ['legacy', {}, {}, true, {}],
      ] as const) {
        await adminSql(
          `insert into public.connector_operations (workspace_id, connector_id, key, name, path, input_schema, output_schema, read_only, query) values ($1, $2, $3, $3, $4, $5::jsonb, $6::jsonb, $7, $8::jsonb)`,
          [ws, c.id, key, `/erp/${key}`, JSON.stringify(input), JSON.stringify(output), readOnly, JSON.stringify(query)],
        );
      }
      // a published constant function: {score: 42}
      const fn = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'risk_score_fn', name: 'risk' })).body as { id: string };
      const draft = (await as('alice').post(`/v1/functions/${fn.id}/draft`)).body as { id: string };
      expect((await as('alice').put(`/v1/function-versions/${draft.id}`).send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({ score: 42 })', tests: [{ name: 't', input: {}, expect: { score: 42 } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${draft.id}/publish`)).status).toBe(200);
      fnRef = { functionId: fn.id, versionId: null, bindings: [] };

      const table = await makeTable(ws, 'alice', 'pipe_erp', [colReq('text', { key: 'vendor', required: true }), colReq('number', { key: 'amount' }), colReq('number', { key: 'risk_score' })]);
      tableId = table.id;
      const w = await makeWorkflow(ws, 'alice', {
        key: 'pipe_erp_wf',
        states: [
          { key: 'start', name: 'Start', kind: 'initial' },
          { key: 'done', name: 'Done', kind: 'final' },
        ],
        transitions: [
          {
            key: 'approve_credit',
            name: 'Approve with credit',
            fromStateKey: 'start',
            toStateKey: 'done',
            preCalls: [credit()],
            checks: [check('within_limit', { '>=': [{ var: 'calls.credit.limit' }, { var: 'row.amount' }] })],
          },
          { key: 'slow_call', name: 'Slow', fromStateKey: 'start', toStateKey: 'done', preCalls: [credit({ key: 'slow', operation: 'erp.slow', inputs: {}, map: {}, pass: true, message: 'ERP did not answer', timeoutMs: 500 })] },
          {
            key: 'approve_slow',
            name: 'Approve slow',
            fromStateKey: 'start',
            toStateKey: 'done',
            // three calls of ~700 ms (the ms differ so no call is reused): 2.1 s against a 1.5 s test deadline
            preCalls: [700, 701, 702].map((ms, i) => credit({ key: `slow${i}`, operation: 'erp.slow', inputs: { ms: String(ms) }, map: {}, pass: true, message: 'ERP did not answer', timeoutMs: 10_000 })),
          },
          { key: 'legacy_call', name: 'Legacy', fromStateKey: 'start', toStateKey: 'done', preCalls: [credit({ key: 'legacy', operation: 'erp.legacy', inputs: {}, map: {}, pass: true, message: 'Legacy check' })] },
          {
            key: 'scored',
            name: 'Scored',
            fromStateKey: 'start',
            toStateKey: 'done',
            inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { risk_score: num() } },
            transforms: [{ key: 'risk', function: fnRef, map: { score: { column: 'risk_score' } } }],
          },
        ],
        binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
      });
      wfId = w.workflowId;
      statusColumnId = ((await as('alice').get(`/v1/workflows/${wfId}`)).body as { statusColumnId: string }).statusColumnId;
    });
    afterEach(() => {
      for (const s of spies) s.mockRestore();
      spies = [];
      fakeCalls = [];
    });
    afterAll(async () => {
      await mocks?.close();
    });

    test('the port is the real IntegrationsService: a passing pre-call writes one pre_call ledger row as the workflow service identity', async () => {
      recordExecutor();
      const run = await newRun('ACME', 100);
      const r = await fire('alice', run, 'approve_credit', { input: {}, confirmWarnings: true });
      expect(r.status).toBe(200);
      expect(fakeCalls).toHaveLength(1);
      const rows = await adminSql<{ context: string; ok: boolean; status_code: number; actor_id: string | null; inputs: unknown; output: unknown }>(
        `select context, ok, status_code, actor_id, inputs, output from integration_calls where run_id = $1`,
        [run],
      );
      // O logs the inputs verbatim as rendered, which is what reuse matches on; a service identity has no user id
      expect(rows).toEqual([{ context: 'pre_call', ok: true, status_code: 200, actor_id: null, inputs: { vendor: 'ACME' }, output: { vendor: 'ACME', limit: 50000, ok: true } }]);
    });

    test('a failing pass blocks with the pre-call message and logs the call', async () => {
      recordExecutor();
      const run = await newRun('BAD-1', 100);
      const r = await fire('alice', run, 'approve_credit', { input: {}, confirmWarnings: true });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'precheck_failed', message: 'Credit check failed', details: { key: 'credit', message: 'Credit check failed' } });
      const rows = await ledger(run);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ context: 'pre_call', ok: true, operation_key: 'credit' });
      expect(fakeCalls[0]).toMatchObject({ operation: 'erp.credit', inputs: { vendor: 'BAD-1' }, context: 'pre_call', runId: run, requireReadOnly: true, rowRef: { tableId } });
      // a dry run reports it as a result: 200, the failed pre_calls step carries the call id, the stages after it are skipped
      const dry = await fire('alice', run, 'approve_credit', { input: {}, dryRun: true });
      expect(dry.status).toBe(200);
      const steps = stepsOf(dry);
      expect(steps.map((x) => x.stage)).toEqual(STAGES);
      expect(steps[3]).toMatchObject({ stage: 'pre_calls', key: 'credit', status: 'failed' });
      expect(steps.slice(4).every((x) => x.status === 'skipped')).toBe(true);
      expect(await stateOf(run)).toBe('start');
    });

    test('a timeout blocks within timeoutMs', async () => {
      recordExecutor();
      const run = await newRun('ACME', 100);
      const t0 = Date.now();
      const r = await fire('alice', run, 'slow_call', { input: {}, confirmWarnings: true });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'precheck_failed', details: { key: 'slow', message: 'ERP did not answer' } });
      const rows = await ledger(run);
      expect(rows).toHaveLength(1);
      expect(rows[0].ok).toBe(false);
    });

    test('slow pre-calls past the pipeline deadline are 504 pipeline_timeout (stage pre_calls), nothing is committed', async () => {
      recordExecutor();
      hooks.deadlineMs = 1500; // stands in for 20 s
      try {
        const run = await newRun('ACME', 100);
        const hist = await historyCount(run);
        const t0 = Date.now();
        const r = await fire('alice', run, 'approve_slow', { input: {}, confirmWarnings: true });
        expect(r.status).toBe(504);
        expect(r.body).toMatchObject({ code: 'pipeline_timeout', details: { stage: 'pre_calls' } });
        expect(Date.now() - t0).toBeLessThan(2500);
        expect(await stateOf(run)).toBe('start');
        expect(await historyCount(run)).toBe(hist);
        // each pre-call had min(configured, remaining); a call that would start with nothing left is not made at all
        expect(fakeCalls.length).toBeGreaterThanOrEqual(2);
        expect(fakeCalls.length).toBeLessThanOrEqual(3);
        // the clamp min(configured, remaining) bit: some call got strictly less than the configured 10000 and no more than the 1500 ms budget
        const smallest = Math.min(...fakeCalls.map((c) => c.timeoutMs ?? Infinity));
        expect(smallest).toBeLessThan(10000);
        expect(smallest).toBeLessThanOrEqual(1500);
      } finally {
        hooks.deadlineMs = undefined;
      }
    });

    test("an executor that ignores the abort signal and never answers is given up on by D's own budget + 500 ms guard", async () => {
      const port = t.app.get(IntegrationsService);
      spies.push(jest.spyOn(port, 'execute').mockImplementation(() => new Promise<ExecuteResult>(() => undefined)));
      const run = await newRun('ACME', 100);
      const t0 = Date.now();
      const r = await fire('alice', run, 'slow_call', { input: {}, confirmWarnings: true }); // timeoutMs 500
      const took = Date.now() - t0;
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'precheck_failed', details: { key: 'slow', message: 'ERP did not answer' } });
      expect(took).toBeGreaterThanOrEqual(500);
      expect(took).toBeLessThan(500 + 500 + 1000);
    });

    test('calls.<key> feeds post-pass checks and the values the commit stage will read', async () => {
      recordExecutor();
      const cap = captureCommit();
      const ok = await newRun('ACME', 100);
      expect((await fire('alice', ok, 'approve_credit', { input: {}, confirmWarnings: true })).status).toBe(200);
      expect(cap.seen()?.calls).toEqual({ credit: { limit: 50000 } });
      const steps = cap.seen()?.steps ?? [];
      expect(steps.map((x) => `${x.stage}:${x.status}`)).toEqual([
        'access:passed', 'input:passed', 'checks:passed', 'pre_calls:passed', 'checks:passed', 'transforms:skipped', 'commit:passed', 'post_actions:skipped', 'timers:skipped',
      ]);
      // the check `calls.credit.limit >= row.amount` runs after stage 4 and blocks when the limit is too small
      const big = await newRun('ACME', 90000);
      const r = await fire('alice', big, 'approve_credit', { input: {}, confirmWarnings: true });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'checks_failed', details: { failures: [expect.objectContaining({ key: 'within_limit' })] } });
    });

    test('a successful pre-call is reused within max_age_minutes: dryRun then submit calls once', async () => {
      recordExecutor();
      const cap = captureCommit();
      const run = await newRun('ACME', 100);
      const dry = await fire('alice', run, 'approve_credit', { input: {}, dryRun: true });
      expect(dry.status).toBe(200);
      expect(stepsOf(dry)[3]).toMatchObject({ stage: 'pre_calls', status: 'passed' });
      expect(stepsOf(dry)[3].message).toBe('dry run: declared read-only call');
      const real = await fire('alice', run, 'approve_credit', { input: {}, confirmWarnings: true });
      expect(real.status).toBe(200);
      expect(fakeCalls).toHaveLength(1);
      const rows = await ledger(run);
      expect(rows).toHaveLength(1);
      const reused = cap.seen()?.steps.find((x) => x.stage === 'pre_calls');
      expect(reused).toMatchObject({ status: 'passed', message: 'reused', callId: rows[0].id });
      expect(cap.seen()?.calls).toEqual({ credit: { limit: 50000 } });
      // another run does not reuse it; an older call is not reused either
      const other = await newRun('ACME', 100);
      await fire('alice', other, 'approve_credit', { input: {}, dryRun: true });
      expect(fakeCalls).toHaveLength(2);
      await adminSql(`update integration_calls set created_at = now() - interval '11 minutes' where run_id = $1`, [other]);
      await fire('alice', other, 'approve_credit', { input: {}, dryRun: true });
      expect(fakeCalls).toHaveLength(3);
    });

    test('a transform output is written to its mapped column and a forged input of the same name is ignored', async () => {
      const run = await newRun('ACME', 100);
      // dry run: the transform ran (step) without a function_results row
      const dry = await fire('alice', run, 'scored', { input: { risk_score: 999 }, dryRun: true });
      expect(dry.status).toBe(200);
      expect(stepsOf(dry)[5]).toMatchObject({ stage: 'transforms', key: 'risk', status: 'passed' });
      expect(await adminSql(`select 1 from function_results where run_id = $1`, [run])).toHaveLength(0);
      const cap = captureCommit();
      const r = await fire('alice', run, 'scored', { input: { risk_score: 999 }, confirmWarnings: true });
      expect(r.status).toBe(200);
      // `risk_score` is declared by the input schema, so stage 2 sent the forged 999 to the column: the transform wins
      expect(cap.seen()?.values.columns).toEqual({ risk_score: 42 });
      const audit = await adminSql<{ context: string }>(`select context from function_results where run_id = $1`, [run]);
      expect(audit).toEqual([{ context: 'transform' }]);
    });

    test('a non read-only operation configured as a pre-call is refused at runtime (legacy row)', async () => {
      recordExecutor();
      await adminSql(`update public.connector_operations set read_only = false where workspace_id = $1 and key = 'legacy'`, [ws]);
      const run = await newRun('ACME', 100);
      const r = await fire('alice', run, 'legacy_call', { input: {}, confirmWarnings: true });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'precheck_failed', message: 'operation is not read-only', details: { key: 'legacy', message: 'operation is not read-only' } });
      expect(fakeCalls).toHaveLength(0);
      expect(await ledger(run)).toHaveLength(0);
    });

    test('the transform output is persisted to the row column, pre-calls are logged on the run timeline', async () => {
      recordExecutor();
      const run = await newRun('ACME', 100);
      const r = await fire('alice', run, 'scored', { input: { risk_score: 999 }, confirmWarnings: true });
      expect(r.status).toBe(200);
      // the transform wins over the forged input of the same name, and the committed row says so
      expect((r.body as TransitionResult).row?.values).toMatchObject({ risk_score: 42, stage: 'done' });
      const [rec] = await adminSql<{ risk_score: string }>(`select ${await pcol(tableId, 'risk_score')} as risk_score from ${await physical(tableId)} where id = (select row_id from workflow_runs where id = $1)`, [run]);
      expect(Number(rec.risk_score)).toBe(42);
      const [h] = await adminSql<{ steps: PipelineStepResult[] }>(`select steps from run_history where run_id = $1 and kind = 'transition'`, [run]);
      expect(h.steps.find((x) => x.stage === 'transforms')).toMatchObject({ key: 'risk', status: 'passed' });
      // a pre-call is on the run timeline with the ledger row it made
      const credit = await newRun('ACME', 100);
      expect((await fire('alice', credit, 'approve_credit', { input: {}, confirmWarnings: true })).status).toBe(200);
      const [ch] = await adminSql<{ steps: PipelineStepResult[] }>(`select steps from run_history where run_id = $1 and kind = 'transition'`, [credit]);
      const call = ch.steps.find((x) => x.stage === 'pre_calls');
      expect(call).toMatchObject({ key: 'credit', status: 'passed' });
      expect(call?.callId).toBe((await ledger(credit))[0].id);
    });

    test('stage order is recorded on the run timeline (access, input, checks, pre_calls, checks, transforms, commit, post_actions, timers)', async () => {
      recordExecutor();
      const run = await newRun('ACME', 100);
      expect((await fire('alice', run, 'approve_credit', { input: {}, confirmWarnings: true })).status).toBe(200);
      const [h] = await adminSql<{ steps: PipelineStepResult[] }>(`select steps from run_history where run_id = $1 and kind = 'transition'`, [run]);
      expect(h.steps.map((x) => `${x.stage}:${x.status}`)).toEqual([
        'access:passed', 'input:passed', 'checks:passed', 'pre_calls:passed', 'checks:passed', 'transforms:skipped', 'commit:passed', 'post_actions:skipped', 'timers:skipped',
      ]);
      // the same list is what the route answers
      expect(await stateOf(run)).toBe('done');
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------- Task 12
// Stage 5: the commit under locks, `seen` comparison, the single retry, the row and status column writes (origin workflow).
describe('[engine] commit stage', () => {
  const hooks: PipelineHooks = {};
  /** A run-move hook that fails on demand, AFTER the row, status column, run and history writes of the commit (atomicity test). */
  const moveFault = { fail: false };
  const moveHooks = [...defaultRunMoveHooks(), { order: 90, onMove: async (): Promise<void> => { if (moveFault.fail) throw new Error('injected failure after the writes'); } }];
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let statusColumnId: string;
  let plainWf: string;
  let plainVersion: string;

  const physical = async (): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const fire = (user: SeedUser, runId: string, key: string, body: Record<string, unknown> = { input: {}, confirmWarnings: true }) => as(user).post(`/v1/runs/${runId}/transitions/${key}`).send(body);
  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const historyCount = async (runId: string, kind: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from run_history where run_id = $1 and kind = $2`, [runId, kind]))[0].n);

  /** A bound run in `review` (row created, started, submitted through the real pipeline). */
  const reviewRun = async (): Promise<{ run: string; rowId: string }> => {
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme', amount: 1 } });
    expect(row.status).toBe(201);
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    expect(started.status).toBe(201);
    const run = (started.body as RunDTO).id;
    expect((await fire('alice', run, 'submit')).status).toBe(200);
    return { run, rowId: row.body.id as string };
  };
  /** The test seam edits the row after stage 4b, `times` times (once per attempt), and counts how often the checks ran. */
  const editRowDuringChecks = (rowId: string, times: number): { checksRuns: () => number } => {
    let runs = 0;
    hooks.afterPreCommit = async () => {
      runs += 1;
      if (runs <= times) await adminSql(`update ${await physical()} set ${await pcol(tableId, 'name')} = $2, version = version + 1 where id = $1`, [rowId, `edited ${runs}`]);
    };
    return { checksRuns: () => runs };
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }, { provide: RUN_MOVE_HOOKS, useValue: moveHooks }] });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'bob', ['approver']);
    const table = await makeTable(ws, 'alice', 'commit_orders', [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' })]);
    tableId = table.id;
    const amount: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { amount: num() } };
    const w = await makeWorkflow(ws, 'alice', {
      key: 'commit_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 'approve', name: 'Approve', fromStateKey: 'review', toStateKey: 'done', inputSchema: amount, checks: [check('sane', PASS)] },
        { key: 'guarded', name: 'Guarded', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    // `guarded`: approvers only (bob), and only while the row's name is 'Acme' (the owner would bypass both, so bob fires it)
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set allowed_roles = '{approver}', condition = $2::jsonb where version_id = $1 and key = 'guarded'`, [w.versionId, JSON.stringify({ '==': [{ var: 'row.name' }, 'Acme'] })]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    await setGrant(ws, tableId, 'approver', ['view']);
    expect((await as('alice').put(`/v1/workflows/${w.workflowId}/access/approver`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const plain = await makeWorkflow(ws, 'alice', {
      key: 'commit_plain',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    plainWf = plain.workflowId;
    plainVersion = plain.versionId;
  });
  afterEach(() => {
    hooks.afterPreCommit = undefined;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a row edit between the checks and the commit is detected, retried once, then row_changed (the checks ran twice)', async () => {
    const { run, rowId } = await reviewRun();
    const edits = editRowDuringChecks(rowId, 2);
    const r = await fire('alice', run, 'approve', { input: {}, confirmWarnings: true });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'row_changed', message: 'Data changed, run the checks again' });
    expect(edits.checksRuns()).toBe(2);
    expect(await stateOf(run)).toBe('review');
    expect(await historyCount(run, 'transition')).toBe(1); // only `submit`
  });

  test('one intervening edit is absorbed by the retry: 200, the checks ran twice, one history row', async () => {
    const { run, rowId } = await reviewRun();
    const edits = editRowDuringChecks(rowId, 1);
    const r = await fire('alice', run, 'approve', { input: { amount: 7 }, confirmWarnings: true });
    expect(r.status).toBe(200);
    expect(edits.checksRuns()).toBe(2);
    expect(await stateOf(run)).toBe('done');
    expect(await historyCount(run, 'transition')).toBe(2);
    // the retry re-read the row: the edit made during the first attempt is in the committed row
    const [rec] = await adminSql<{ name: string; amount: string }>(`select ${await pcol(tableId, 'name')} as name, ${await pcol(tableId, 'amount')} as amount from ${await physical()} where id = $1`, [rowId]);
    expect(rec.name).toBe('edited 1');
    expect(Number(rec.amount)).toBe(7);
  });

  test('the retry runs stage 1 again: a row edit that breaks the transition condition makes the second attempt 403 transition_condition', async () => {
    const { run, rowId } = await reviewRun();
    // baseline: bob may fire it while the name is 'Acme' (dry run, nothing moves)
    expect((await fire('bob', run, 'guarded', { input: {}, dryRun: true })).status).toBe(200);
    let runs = 0;
    hooks.afterPreCommit = async () => {
      runs += 1;
      if (runs === 1) await adminSql(`update ${await physical()} set ${await pcol(tableId, 'name')} = 'Other', version = version + 1 where id = $1`, [rowId]);
    };
    const r = await fire('bob', run, 'guarded');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('transition_condition');
    expect(runs).toBe(1); // the retry stopped in stage 1, before the commit hook point
    expect(await stateOf(run)).toBe('review');
    expect(await historyCount(run, 'transition')).toBe(1);
  });

  test('a run cancelled between the checks and the commit is 409 run_not_running (no retry), nothing written', async () => {
    const { run } = await reviewRun();
    let runs = 0;
    hooks.afterPreCommit = async () => {
      runs += 1;
      await adminSql(`update workflow_runs set status = 'cancelled', completed_at = now() where id = $1`, [run]);
    };
    const r = await fire('alice', run, 'approve');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('run_not_running');
    expect(runs).toBe(1);
    expect(await historyCount(run, 'transition')).toBe(1);
  });

  test('a run edited elsewhere (lock_version moved) between the checks and the commit is retried like a row edit', async () => {
    const run = ((await as('alice').post(`/v1/workflows/${plainWf}/runs`).send({ input: {} })).body as RunDTO).id;
    let runs = 0;
    hooks.afterPreCommit = async () => {
      runs += 1;
      if (runs === 1) await adminSql(`update workflow_runs set lock_version = lock_version + 1 where id = $1`, [run]);
    };
    const r = await fire('alice', run, 'finish');
    expect(r.status).toBe(200);
    expect(runs).toBe(2);
    expect(await stateOf(run)).toBe('done');
  });

  test('concurrent fires of one transition commit exactly once: [200, 409], one history row', async () => {
    const { run } = await reviewRun();
    // both fires finish their stages before either commits (the barrier), so the second really is the loser of the row lock
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    hooks.afterPreCommit = async () => {
      arrived += 1;
      if (arrived === 2) release();
      if (arrived <= 2) await Promise.race([gate, new Promise((r) => setTimeout(r, 8000))]);
    };
    // two callers who may both fire it (an empty `allowed_roles` admits only the owner, so the owner fires twice)
    const res = await Promise.all([fire('alice', run, 'approve'), fire('alice', run, 'approve')]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await historyCount(run, 'transition')).toBe(2); // submit + one approve
    expect(await stateOf(run)).toBe('done');
    const loser = res.find((r) => r.status === 409);
    expect(['run_not_running', 'conflict']).toContain(loser?.body.code);
  });

  test('commit writes the mapped columns and the status column as the workflow (origin workflow, run_id) and returns the row', async () => {
    const { run, rowId } = await reviewRun();
    const r = await fire('alice', run, 'approve', { input: { amount: 42 }, confirmWarnings: true });
    expect(r.status).toBe(200);
    expect((r.body as TransitionResult).row?.values).toMatchObject({ amount: 42, stage: 'done', name: 'Acme' });
    const [rec] = await adminSql<{ amount: string; stage: string; version: string }>(`select ${await pcol(tableId, 'amount')} as amount, ${await pcol(tableId, 'stage')} as stage, version from ${await physical()} where id = $1`, [rowId]);
    expect(Number(rec.amount)).toBe(42);
    expect(rec.stage).toBe('done');
    // every row_history row the run wrote is origin workflow and carries its run_id (submit and approve; the set is compared, not the order)
    const hist = await adminSql<{ origin: string; run_id: string | null; actor_id: string | null; changes: Record<string, unknown> }>(
      `select origin, run_id, actor_id, changes from public.row_history where row_id = $1 and run_id = $2`,
      [rowId, run],
    );
    expect(hist.length).toBeGreaterThanOrEqual(2);
    expect(hist.every((x) => x.origin === 'workflow' && x.run_id === run && x.actor_id === SEED.users.alice)).toBe(true);
    expect(hist.some((x) => JSON.stringify(x.changes).includes('42'))).toBe(true);
    // the run's history carries the input and the move
    const [h] = await adminSql<{ input: unknown; actor_kind: string }>(`select input, actor_kind from run_history where run_id = $1 and transition_key = 'approve'`, [run]);
    expect(h).toMatchObject({ input: { amount: 42 }, actor_kind: 'user' });
  });

  test('the status column changes only through the engine: a user write to it is refused, and a refused fire leaves it', async () => {
    const { rowId } = await reviewRun();
    const [row] = await adminSql<{ version: string }>(`select version from ${await physical()} where id = $1`, [rowId]);
    const patch = await as('alice').patch(`/v1/tables/${tableId}/rows/${rowId}`).send({ values: { stage: 'done' }, expectedVersion: Number(row.version) });
    expect(patch.status).toBeGreaterThanOrEqual(400);
    expect(patch.status).toBeLessThan(500);
    expect((await adminSql<{ stage: string }>(`select ${await pcol(tableId, 'stage')} as stage from ${await physical()} where id = $1`, [rowId]))[0].stage).toBe('review');
    void plainVersion;
  });

  test('a commit that fails AFTER the row write rolls everything back: row, status column, row_history, run and run_history unchanged', async () => {
    const { run, rowId } = await reviewRun();
    const snapshot = async () => ({
      row: (await adminSql(`select * from ${await physical()} where id = $1`, [rowId]))[0],
      rowHistory: await adminSql(`select id from public.row_history where row_id = $1 order by id`, [rowId]),
      run: (await adminSql<{ current_state_id: string; lock_version: number; status: string; context: unknown }>(`select current_state_id, lock_version, status, context from workflow_runs where id = $1`, [run]))[0],
      runHistory: await adminSql(`select id from run_history where run_id = $1 order by id`, [run]),
    });
    const before = await snapshot();
    moveFault.fail = true;
    try {
      const bad = await fire('alice', run, 'approve', { input: { amount: 99 }, confirmWarnings: true });
      expect(bad.status).toBe(500);
    } finally {
      moveFault.fail = false;
    }
    const after = await snapshot();
    expect(after).toEqual(before); // the row (amount, stage, version, updated_at), its history, the run and its history: all untouched
    expect(await stateOf(run)).toBe('review');
    // and the very same fire succeeds once the fault is gone
    expect((await fire('alice', run, 'approve', { input: { amount: 99 }, confirmWarnings: true })).status).toBe(200);
  });
});

describe('[engine] idempotent transitions', () => {
  const hooks: PipelineHooks = {};
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let statusColumnId: string;

  const physical = async (): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const send = (runId: string, key: string, body: Record<string, unknown>, idem?: string) => {
    const r = as('alice').post(`/v1/runs/${runId}/transitions/${key}`);
    return (idem ? r.set('Idempotency-Key', idem) : r).send(body);
  };
  const historyCount = async (runId: string, kind: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from run_history where run_id = $1 and kind = $2`, [runId, kind]))[0].n);
  const idemRows = async (key: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*) as n from request_idempotency where workspace_id = $1 and key = $2`, [ws, key]))[0].n);
  const uniq = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 10)}`;
  let preCommits = 0;

  const newRun = async (name = 'Acme'): Promise<{ run: string; rowId: string }> => {
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name } });
    expect(row.status).toBe(201);
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    expect(started.status).toBe(201);
    return { run: (started.body as RunDTO).id, rowId: row.body.id as string };
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', {})).id;
    tableId = (await makeTable(ws, 'alice', 'idem_orders', [colReq('text', { key: 'name' })])).id;
    const w = await makeWorkflow(ws, 'alice', {
      key: 'idem_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'done', inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { note: { type: 'string', 'x-wb-type': 'text' } } } },
        { key: 'named', name: 'Named', fromStateKey: 'start', toStateKey: 'done', checks: [check('acme', { '==': [{ var: 'row.name' }, 'Acme'] })] },
      ],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    hooks.afterPreCommit = async () => {
      preCommits += 1;
    };
  });
  beforeEach(() => {
    preCommits = 0;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a repeated Idempotency-Key returns the stored TransitionResult and commits once (no second evaluation, one history row)', async () => {
    const { run } = await newRun();
    const key = uniq('T');
    const a = await send(run, 'approve', { input: { note: 'x' }, confirmWarnings: true }, key);
    expect(a.status).toBe(200);
    expect(preCommits).toBe(1);
    const b = await send(run, 'approve', { input: { note: 'x' }, confirmWarnings: true }, key);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(preCommits).toBe(1); // no stage ran for the repeat
    expect(await historyCount(run, 'transition')).toBe(1);
    expect(await idemRows(key)).toBe(1);
    expect((a.body as TransitionResult).committed).toBe(true);
  });

  test('the same key with a different body is 422 idempotency_mismatch', async () => {
    const { run } = await newRun();
    const key = uniq('T');
    expect((await send(run, 'approve', { input: { note: 'x' }, confirmWarnings: true }, key)).status).toBe(200);
    const r = await send(run, 'approve', { input: { note: 'y' }, confirmWarnings: true }, key);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('idempotency_mismatch');
    expect(await historyCount(run, 'transition')).toBe(1);
  });

  test('concurrent repeats: exactly one commit; the other is 409 idempotency_in_progress or the replay', async () => {
    const { run } = await newRun();
    const key = uniq('T');
    const res = await Promise.all([1, 2, 3].map(() => send(run, 'approve', { input: {}, confirmWarnings: true }, key)));
    const codes = res.map((r) => (r.status === 200 ? 'ok' : (r.body as { code: string }).code));
    expect(codes.filter((c) => c === 'ok').length).toBeGreaterThanOrEqual(1);
    expect(codes.filter((c) => c !== 'ok' && c !== 'idempotency_in_progress' && c !== 'conflict' && c !== 'run_not_running')).toEqual([]);
    expect(await historyCount(run, 'transition')).toBe(1);
    expect(await idemRows(key)).toBe(1);
    const bodies = res.filter((r) => r.status === 200).map((r) => r.body);
    for (const b of bodies) expect(b).toEqual(bodies[0]);
  });

  test('a 422 checks_failed does not store the key (fix the data, resend the same key: 200); a dryRun ignores the key', async () => {
    const { run, rowId } = await newRun('Wrong');
    const key = uniq('T');
    const body = { input: {}, confirmWarnings: true };
    const first = await send(run, 'named', body, key);
    expect(first.status).toBe(422);
    expect(first.body.code).toBe('checks_failed');
    expect(await idemRows(key)).toBe(0);
    await adminSql(`update ${await physical()} set ${await (async () => `"${(await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'name'`, [tableId]))[0].physical_name}"`)()} = 'Acme', version = version + 1 where id = $1`, [rowId]);
    const second = await send(run, 'named', body, key);
    expect(second.status).toBe(200);
    expect(await idemRows(key)).toBe(1);

    // a dry run neither stores nor replays the key
    const other = await newRun();
    const dryKey = uniq('D');
    const dry = await send(other.run, 'approve', { input: {}, dryRun: true }, dryKey);
    expect(dry.status).toBe(200);
    expect((dry.body as TransitionResult).committed).toBe(false);
    expect(await idemRows(dryKey)).toBe(0);
    const real = await send(other.run, 'approve', { input: {}, confirmWarnings: true }, dryKey);
    expect(real.status).toBe(200);
    expect((real.body as TransitionResult).committed).toBe(true);
  });

  test('a job-driven fire twice with one job commits once and leaves no request_idempotency row', async () => {
    const { run } = await newRun();
    const jobKey = uniq('job');
    const [job] = await adminSql<{ id: string }>(
      `insert into public.jobs (workspace_id, kind, queue, idempotency_key, run_id) values ($1, 'signal', 'wb_jobs', $2, $3) returning id`,
      [ws, jobKey, run],
    );
    const sys = { workspaceId: ws, requestId: `job-${jobKey}`, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } };
    const svc = t.app.get(PipelineService);
    const fireOnce = () => svc.fire(sys, run, 'approve', { input: {} }, { trigger: 'signal', grantedKey: 'approve', job: { id: job.id, idempotencyKey: jobKey } });
    const idemBefore = Number((await adminSql<{ n: string }>(`select count(*) as n from request_idempotency where workspace_id = $1`, [ws]))[0].n);
    const a = await fireOnce();
    const b = await fireOnce();
    expect(a.committed).toBe(true);
    expect(b.run.id).toBe(a.run.id);
    expect(b.run.state).toEqual(a.run.state);
    expect(await historyCount(run, 'signal')).toBe(1);
    const [j] = await adminSql<{ result: { runId?: string } }>(`select result from public.jobs where workspace_id = $1 and id = $2`, [ws, job.id]);
    expect(j.result.runId).toBe(run);
    expect(Number((await adminSql<{ n: string }>(`select count(*) as n from request_idempotency where workspace_id = $1`, [ws]))[0].n)).toBe(idemBefore);
  });

  test('in-commit replay: a delivery that passed the early check while another committed is answered under the job lock, nothing moves twice', async () => {
    const { run } = await newRun();
    const jobKey = uniq('job');
    const [job] = await adminSql<{ id: string }>(
      `insert into public.jobs (workspace_id, kind, queue, idempotency_key, run_id) values ($1, 'signal', 'wb_jobs', $2, $3) returning id`,
      [ws, jobKey, run],
    );
    const sys = { workspaceId: ws, requestId: `job-${jobKey}`, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} } };
    const svc = t.app.get(PipelineService);
    const fireOnce = () => svc.fire(sys, run, 'approve', { input: {} }, { trigger: 'signal', grantedKey: 'approve', job: { id: job.id, idempotencyKey: jobKey } });
    // delivery A passes the early `jobs.result` check (no result yet); before it commits, delivery B runs to the end
    let inner: Promise<TransitionResult> | undefined;
    hooks.afterPreCommit = async () => {
      hooks.afterPreCommit = undefined;
      inner = fireOnce();
      await inner;
    };
    try {
      const a = await fireOnce();
      const b = await inner;
      expect(b?.steps.length).toBeGreaterThan(0); // B really committed
      expect(a.committed).toBe(true);
      expect(a.steps).toEqual([]); // A was the in-commit replay
      expect(a.run.id).toBe(run);
      expect(await historyCount(run, 'signal')).toBe(1);
    } finally {
      hooks.afterPreCommit = undefined;
    }
  });

  test('the stored result carries the row as the caller sees it', async () => {
    const { run, rowId } = await newRun();
    const key = uniq('T');
    const a = await send(run, 'approve', { input: {}, confirmWarnings: true }, key);
    expect((a.body as TransitionResult).row?.id).toBe(rowId);
    const [stored] = await adminSql<{ response: TransitionResult }>(`select response from request_idempotency where workspace_id = $1 and key = $2`, [ws, key]);
    expect(stored.response.row?.id).toBe(rowId);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Task 13 + 13b: connector post-actions (write-back, retry policy, failure policy, idempotency, three phases). The app binds
// `POST_ACTION_EXECUTOR` to Track O's real IntegrationsService (proved in engine_connector_real.int-spec.ts); this suite overrides it
// with `FakePostActionIntegrations` for FAULT INJECTION (a crash after perform, a pending upstream): it really POSTs to the mock ERP
// over HTTP with the call's `Idempotency-Key` and classifies the answer by the frozen `classifyResponse` rules. Control inputs:
// `erpQuery` (the mock's query string) and `timeoutMs`.
describe('[engine] connector post-actions', () => {
  let t: TestApp;
  let mocks: Mocks;
  let fake: FakePostActionIntegrations;
  let ws: string;
  let tableId: string;
  let seq = 0;

  const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
  const physical = async (): Promise<string> => {
    const [x] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    return `${dataSchemaOf(ws)}."${x.physical_name}"`;
  };
  const stateOf = async (runId: string): Promise<string> =>
    (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const ledgerOf = async (runId: string, kind: string) =>
    (await adminSql<{ id: string; status: string; attempts: number; dead_reason: string | null; last_error: string | null; idempotency_key: string; run_after: Date; max_attempts: number; result: Record<string, unknown> | null; phase: string }>(
      `select id, status, attempts, dead_reason, last_error, idempotency_key, run_after, max_attempts, result, phase from public.jobs where run_id = $1 and kind = $2`,
      [runId, kind],
    ))[0];
  const erpStats = async (key: string): Promise<{ calls: number; created: number }> => (await fetch(`${mocks.url}/erp/stats/${encodeURIComponent(key)}`)).json() as never;
  const stepsOf = async (runId: string): Promise<string[]> =>
    (await adminSql<{ steps: { stage: string; status: string }[] | null }>(`select steps from run_history where run_id = $1 and kind = 'step' order by created_at, id`, [runId]))
      .flatMap((r) => (r.steps ?? []).filter((s) => s.stage === 'post_actions').map((s) => s.status));
  const notificationsOf = (user: string, kind: string) =>
    adminSql<{ title: string; body: string | null; run_id: string | null }>(`select title, body, run_id from public.notifications where workspace_id = $1 and user_id = $2 and kind = $3`, [ws, SEED.users[user as 'bob'], kind]);

  /** A bound workflow start -> awaiting (`approve`, with one connector emitter) -> erp_sync_failed (`erp_failed`, the emitter's fallback). */
  const workflowWith = async (over: Partial<EmitterInput> = {}, inputs: Record<string, unknown> = {}): Promise<{ run: string; rowId: string }> => {
    const n = ++seq;
    const w = await makeWorkflow(ws, 'alice', {
      key: `erp_wf_${n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'awaiting', name: 'Awaiting', kind: 'normal' },
        { key: 'erp_sync_failed', name: 'ERP sync failed', kind: 'final' },
      ],
      transitions: [
        { key: 'approve', name: 'Approve', fromStateKey: 'start', toStateKey: 'awaiting' },
        { key: 'erp_failed', name: 'ERP failed', fromStateKey: 'awaiting', toStateKey: 'erp_sync_failed', systemOnly: true },
      ],
      emitters: [
        {
          emitOn: 'transition',
          transitionKey: 'approve',
          target: 'connector',
          config: { operation: 'erp.create_vendor', inputs: { name: '$.row.name', ...inputs } },
          ...NO_HOOKS,
          writeBack: { 'body.erp_id': { column: 'erp_id' } },
          onFailure: { notify: ['ops'], fireTransition: 'erp_failed' },
          ...over,
        },
      ],
      binding: { tableId, statusColumn: { key: `stage_${n}`, label: `Stage ${n}` } },
    });
    const statusColumnId = ((await as('alice').get(`/v1/workflows/${w.workflowId}`)).body as { statusColumnId: string }).statusColumnId;
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme' } });
    expect(row.status).toBe(201);
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: {} });
    if (started.status !== 201) throw new Error(`start failed: ${started.status} ${JSON.stringify(started.body)}`);
    return { run: (started.body as RunDTO).id, rowId: row.body.id as string };
  };
  /** The worker "dies" once after `perform`, before `finish`: nothing recorded, the claim reappears when the repair sweep replays it. */
  const crashAfterPerformOnce = (kind: string): void => {
    let armed = true;
    t.app.get(JobsRunner).testHooks.beforeFinish = async (msg) => {
      if (armed && msg.kind === kind) {
        armed = false;
        throw new Error('ProcessCrash');
      }
    };
  };
  // the repair sweep's replay of a delivery that never reported back (the claim 'reappears')
  const makeDue = (): Promise<unknown> => redeliverAbandoned('wb_jobs');
  const approve = async (runId: string): Promise<void> => {
    const r = await as('alice').post(`/v1/runs/${runId}/transitions/approve`).send({ input: {}, confirmWarnings: true });
    expect(r.status).toBe(200);
  };
  const erpIdOf = async (rowId: string): Promise<unknown> => {
    const [{ v }] = await adminSql<{ v: unknown }>(`select ${await pcol(tableId, 'erp_id')} as v from ${await physical()} where id = $1`, [rowId]);
    return v;
  };

  beforeAll(async () => {
    mocks = await startMocks();
    fake = new FakePostActionIntegrations(mocks.url);
    t = await createTestApp({ providers: [{ provide: POST_ACTION_EXECUTOR, useValue: fake }] });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await addRole(ws, 'ops', []);
    await setRoleKeys(ws, 'bob', ['ops']);
    tableId = (await makeTable(ws, 'alice', 'erp_vendors', [colReq('text', { key: 'name' }), colReq('text', { key: 'erp_id' })])).id;
    // publish refuses an operation the workspace does not have: the ledger rows are inserted directly (O's service is not here)
    const [conn] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'erp', 'ERP', $2) returning id`, [ws, mocks.url]);
    await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, method, path, idempotent) values ($1, $2, 'create_vendor', 'Create vendor', 'POST', '/erp/vendors', true)`, [ws, conn.id]);
    // a NON-idempotent operation: the mock counts every call to /erp/notes whatever the Idempotency-Key
    await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, method, path, idempotent) values ($1, $2, 'create_note', 'Create note', 'POST', '/erp/notes', false)`, [ws, conn.id]);
  });
  beforeEach(async () => {
    fake.reset();
    t.app.get(JobsRunner).testHooks.beforeFinish = undefined;
    await mocks.reset();
    await fetch(`${mocks.url}/erp/notes`, { method: 'DELETE' });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await mocks?.close();
    await t?.close();
  });

  test('write_back stores the ERP id on the row, once, with a done step and the call id', async () => {
    const { run, rowId } = await workflowWith();
    await approve(run);
    await drainQueue('wb_jobs');
    expect(await erpIdOf(rowId)).toMatch(/^ERP-/);
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'done', attempts: 0 });
    expect(await stepsOf(run)).toEqual(['passed']);
    expect(fake.prepared).toHaveLength(1);
    expect(fake.prepared[0]).toMatchObject({ operation: 'erp.create_vendor', context: 'post_action', runId: run, rowRef: { tableId, rowId }, inputs: { name: 'Acme' } });
    expect(fake.prepared[0].idempotencyKey).toBe((await ledgerOf(run, 'connector')).idempotency_key);
    expect(fake.prepared[0].idempotencyKey).toMatch(/:connector$/);
  });

  test('a run path in writeBack lands in the run context with lock_version + 1', async () => {
    const { run } = await workflowWith({ writeBack: { 'body.erp_id': { run: 'erp.vendor_id' }, status: { run: 'erp.status' } } });
    await approve(run);
    const [before] = await adminSql<{ lock_version: number }>(`select lock_version from workflow_runs where id = $1`, [run]);
    await drainQueue('wb_jobs');
    const [after] = await adminSql<{ lock_version: number; context: { erp?: { vendor_id?: string; status?: number } } }>(`select lock_version, context from workflow_runs where id = $1`, [run]);
    expect(after.context.erp?.vendor_id).toMatch(/^ERP-/);
    expect(after.context.erp?.status).toBe(200);
    expect(after.lock_version).toBe(before.lock_version + 1);
  });

  test('a retried connector post-action sends the same Idempotency-Key and writes back once', async () => {
    crashAfterPerformOnce('connector');
    const { run, rowId } = await workflowWith();
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 }); // delivery 1 performs and "dies" before finish (the row stays dispatched)
    await makeDue(); // the repair sweep replays it
    await drainQueue('wb_jobs', { ignoreDelay: true }); // delivery 2 re-sends with the same key
    const key = (await adminSql<{ idempotency_key: string }>(`select idempotency_key from jobs where run_id = $1 and kind = 'connector'`, [run]))[0].idempotency_key;
    expect(await erpStats(key)).toEqual({ calls: 2, created: 1 });
    expect(await adminSql(`select count(*)::int as n from row_history where run_id = $1 and row_id = $2 and origin = 'workflow' and changes::text like '%ERP-%'`, [run, rowId])).toEqual([{ n: 1 }]);
    expect(await erpIdOf(rowId)).toMatch(/^ERP-/);
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'done', attempts: 0 });
  });

  test('every failed attempt adds a failed step; 503 twice then 200 writes back once', async () => {
    const { run, rowId } = await workflowWith({ retry: { max: 5, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'fail=2' });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(fake.prepared).toHaveLength(3);
    expect(new Set(fake.prepared.map((c) => c.idempotencyKey)).size).toBe(1);
    expect(await stepsOf(run)).toEqual(['failed', 'failed', 'passed']);
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'done', attempts: 2 });
    expect(await erpIdOf(rowId)).toMatch(/^ERP-/);
  });

  test('retry {max: 3, backoff: fixed, baseSeconds: 5} then the failure transition', async () => {
    const { run, rowId } = await workflowWith({ retry: { max: 3, backoff: 'fixed', baseSeconds: 5 } }, { erpQuery: 'fail=10' });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 10 });
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'dead', attempts: 3, max_attempts: 3 });
    expect(fake.prepared).toHaveLength(3);
    expect(await stateOf(run)).toBe('erp_sync_failed');
    expect(await erpIdOf(rowId)).toBeNull();
    const n = await notificationsOf('bob', 'action_failed');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ run_id: run });
    expect(await stepsOf(run)).toEqual(['failed', 'failed', 'failed']);
  });

  test('a retry waits the policy delay: fixed 5 s is the floor of the re-send delay (N adds its own backoff on FinishRetry)', async () => {
    const { run } = await workflowWith({ retry: { max: 3, backoff: 'fixed', baseSeconds: 5 } }, { erpQuery: 'fail=10' });
    await approve(run);
    await drainQueue('wb_jobs', { maxRounds: 1 });
    const j = await ledgerOf(run, 'connector');
    expect(j).toMatchObject({ status: 'failed', attempts: 1 });
    const ahead = new Date(j.run_after).getTime() - Date.now();
    // FinishRetry is `max(retryInSeconds, backoffSeconds(n))` in N's runner: the policy is a floor, never shorter
    expect(ahead).toBeGreaterThan(3_500);
  });

  test('a permanent answer (400) is dead at once and runs the failure policy without retrying', async () => {
    const { run } = await workflowWith({ retry: { max: 5, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'status=400' });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(fake.prepared.filter((c) => c.runId === run)).toHaveLength(1);
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'dead', attempts: 1 });
    expect(await stateOf(run)).toBe('erp_sync_failed');
    expect(await stepsOf(run)).toEqual(['failed']);
  });

  test('a refused call (executor throws bad_request) is permanent too', async () => {
    const { run } = await workflowWith();
    fake.refuseNext = new PlatformError('bad_request', 'unknown operation');
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'dead', attempts: 1 });
    expect(await stateOf(run)).toBe('erp_sync_failed');
  });

  test('a redelivered message for a done job does not call upstream again', async () => {
    const { run } = await workflowWith();
    await approve(run);
    await drainQueue('wb_jobs');
    const job = await ledgerOf(run, 'connector');
    expect(job.status).toBe('done');
    expect(fake.prepared).toHaveLength(1);
    const msg = (await readQueue('wb_jobs')).find((m) => m.jobId === job.id);
    expect(msg).toBeDefined();
    await sendToOutbox('wb_jobs', msg as unknown as Record<string, unknown>);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(fake.prepared).toHaveLength(1);
    expect(await erpStats(job.idempotency_key)).toEqual({ calls: 1, created: 1 });
    expect((await ledgerOf(run, 'connector')).status).toBe('done');
  });

  test('a fallback named only by the emitter is fired (grant re-derived from the emitter), and a forged one is refused', async () => {
    const { run } = await workflowWith({ retry: { max: 1, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'fail=10' });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(await stateOf(run)).toBe('erp_sync_failed');
    const [j] = await adminSql<{ status: string; result: { fired?: boolean } | null }>(`select status, result from public.jobs where run_id = $1 and kind = 'fire_transition'`, [run]);
    expect(j).toMatchObject({ status: 'done', result: { fired: true } });
  });

  /** A job the pipeline would never have written: straight into the ledger and the queue. */
  const forgeJob = async (kind: 'fire_transition' | 'connector', run: string, payload: Record<string, unknown>): Promise<void> => {
    await t.app.get(DbService).withWorker(ws, `forge-${randomUUID()}`, (tx) =>
      t.app.get(EngineJobsService).queue(tx, { workspaceId: ws, kind, idempotencyKey: `forged:${randomUUID()}`, payload, runId: run, rootRunId: run, depth: 0 }),
    );
  };
  const lockOf = async (runId: string): Promise<number> => (await adminSql<{ lock_version: number }>(`select lock_version from workflow_runs where id = $1`, [runId]))[0].lock_version;
  const emitterOf = async (runId: string): Promise<string> =>
    (await adminSql<{ id: string }>(`select e.id from emitters e join workflow_runs r on r.version_id = e.version_id where r.id = $1`, [runId]))[0].id;

  for (const [name, over] of [
    ['no enabled emitter names the key', { onFailure: null }],
    ['the emitter that names the key is disabled', { enabled: false }],
  ] as const) {
    test(`a forged fallback is refused with transition_role and the run stays: ${name}`, async () => {
      const { run } = await workflowWith(over);
      await approve(run);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await stateOf(run)).toBe('awaiting');
      const lock = await lockOf(run);
      await forgeJob('fire_transition', run, { runId: run, key: 'erp_failed', input: {}, trigger: 'fallback', lockVersion: lock });
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const [j] = await adminSql<{ status: string; last_error: string | null }>(`select status, last_error from public.jobs where run_id = $1 and kind = 'fire_transition'`, [run]);
      expect(j.status).not.toBe('done');
      expect(j.last_error).toMatch(/transition_role/);
      expect(await stateOf(run)).toBe('awaiting');
      expect(await lockOf(run)).toBe(lock);
    });
  }

  test('a connector job for a disabled emitter is refused before any call; the notification goes out, no fallback is queued', async () => {
    const { run, rowId } = await workflowWith({ enabled: false });
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(await ledgerOf(run, 'connector')).toBeUndefined();
    await forgeJob('connector', run, { actionId: await emitterOf(run), operation: 'erp.create_vendor', runId: run, rowRef: { tableId, rowId }, inputsSnapshot: { name: 'Acme' } });
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'dead', attempts: 1 });
    expect((await ledgerOf(run, 'connector')).last_error).toMatch(/invalid_config: .*disabled/);
    expect(fake.prepared.filter((c) => c.runId === run)).toHaveLength(0);
    expect(await adminSql(`select 1 from public.jobs where run_id = $1 and kind = 'fire_transition'`, [run])).toHaveLength(0);
    expect((await notificationsOf('bob', 'action_failed')).filter((n) => n.run_id === run)).toHaveLength(1);
    expect(await stateOf(run)).toBe('awaiting');
  });

  test('write_back to the status column is refused permanently (no retry) and the job dies with on_failure applied', async () => {
    // save-time validation refuses an engine column, so the emitter row is edited after: the run-time guard is the defence for a hand-edited one
    const { run, rowId } = await workflowWith({ writeBack: { 'body.erp_id': { column: 'erp_id' } }, retry: { max: 5, backoff: 'fixed', baseSeconds: 1 } });
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica'); // the published-graph lock trigger
      await c.query(`update public.emitters set write_back = $2::jsonb where id = $1`, [await emitterOf(run), JSON.stringify({ 'body.erp_id': { column: `erp_wf_${seq}` } })]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    await approve(run);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    const j = await ledgerOf(run, 'connector');
    // the call went out and is recorded: the write-back refusal ends the job permanently, it does not roll the ledger row back
    expect(j).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
    expect(fake.prepared.filter((c) => c.runId === run)).toHaveLength(1);
    expect(await adminSql(`select 1 from public.integration_calls where run_id = $1`, [run])).toHaveLength(1);
    expect(await stepsOf(run)).toEqual(['failed']);
    expect(await erpIdOf(rowId)).toBeNull();
    expect(await stateOf(run)).toBe('erp_sync_failed');
    expect((await notificationsOf('bob', 'action_failed')).filter((n) => n.run_id === run)).toHaveLength(1);
  });

  test('the emitter vanishing between perform and finish still keeps the integration_calls row (finishCall runs before any read); the job dies permanent', async () => {
    const { run } = await workflowWith();
    await approve(run);
    const id = await emitterOf(run);
    t.app.get(JobsRunner).testHooks.beforeFinish = async (msg) => {
      if (msg.kind !== 'connector') return;
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query('set local session_replication_role = replica'); // the published-graph lock trigger
        await c.query(`update public.emitters set id = gen_random_uuid() where id = $1`, [id]);
        await c.query('commit');
      } finally {
        c.release();
      }
    };
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
    expect(await adminSql(`select 1 from public.integration_calls where run_id = $1`, [run])).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------------------------------------------- Task 13b
  // Three phases (Rev 7 H1/H6, Rev 7b F2/F4/F7): the upstream call runs with no transaction open; `finish` commits the attempt.
  describe('three phases', () => {
    const noteWorkflow = (query: string, over: Partial<EmitterInput> = {}) =>
      workflowWith({
        config: { operation: 'erp.create_note', inputs: { name: '$.row.name', erpQuery: query, timeoutMs: 500 } },
        writeBack: null,
        retry: { max: 3, backoff: 'fixed', baseSeconds: 1 },
        ...over,
      });
    const noteCalls = async (): Promise<number> => ((await (await fetch(`${mocks.url}/erp/notes/stats`)).json()) as { calls: number }).calls;
    const callRows = (runId: string) => adminSql<{ ok: boolean; status_code: number | null }>(`select ok, status_code from public.integration_calls where run_id = $1 order by created_at, id`, [runId]);

    test('a 429 with Retry-After: 120 waits at least that long, and the attempt is recorded (failed step, call row)', async () => {
      const { run } = await workflowWith({ retry: { max: 3, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'status=429&retryAfter=120' });
      await approve(run);
      await drainQueue('wb_jobs', { maxRounds: 1 });
      const j = await ledgerOf(run, 'connector');
      expect(j).toMatchObject({ status: 'failed', attempts: 1 });
      expect(new Date(j.run_after).getTime() - Date.now()).toBeGreaterThan(119_000);
      expect(await stepsOf(run)).toEqual(['failed']);
      expect(await callRows(run)).toEqual([{ ok: false, status_code: 429 }]);
    });

    test('a permanent answer keeps its integration_calls row and failed step (FinishDead commits finish\'s writes)', async () => {
      const { run } = await workflowWith({ retry: { max: 5, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'status=400' });
      await approve(run);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'dead', attempts: 1 });
      expect(await callRows(run)).toEqual([{ ok: false, status_code: 400 }]);
      expect(await stepsOf(run)).toEqual(['failed']);
      expect((await notificationsOf('bob', 'action_failed')).filter((n) => n.run_id === run)).toHaveLength(1);
      expect(await stateOf(run)).toBe('erp_sync_failed');
    });

    test('a timeout after send on a NON-idempotent operation is never re-sent: dead reconcile_failed, one upstream call, on_failure once', async () => {
      const { run } = await noteWorkflow('delayMs=3000');
      await approve(run);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const j = await ledgerOf(run, 'connector');
      expect(j).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed' });
      expect(await noteCalls()).toBe(1);
      expect(await stateOf(run)).toBe('erp_sync_failed');
      expect((await notificationsOf('bob', 'action_failed')).filter((n) => n.run_id === run)).toHaveLength(1);
      expect(await callRows(run)).toEqual([{ ok: false, status_code: null }]);
    });

    test('a timeout after send on an idempotent operation is retried with the same key: two calls, one vendor, written back once', async () => {
      const { run, rowId } = await workflowWith({ retry: { max: 3, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'delayMsOnce=3000', timeoutMs: 500 });
      await approve(run);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const j = await ledgerOf(run, 'connector');
      expect(j).toMatchObject({ status: 'done', attempts: 1 });
      expect(await erpStats(j.idempotency_key)).toEqual({ calls: 2, created: 1 });
      expect(await erpIdOf(rowId)).toMatch(/^ERP-/);
      expect(await stepsOf(run)).toEqual(['failed', 'passed']);
    });

    test('inputsSnapshot (Rev 7b F7): the call sends what was rendered at commit, even after the row changed; request_hash covers {operation, inputs}', async () => {
      const { run, rowId } = await workflowWith();
      await approve(run);
      const [job] = await adminSql<{ payload: { inputsSnapshot: Record<string, unknown>; operation: string } }>(`select payload from public.jobs where run_id = $1 and kind = 'connector'`, [run]);
      expect(job.payload.inputsSnapshot).toEqual({ name: 'Acme' });
      await adminSql(`update ${await physical()} set ${await pcol(tableId, 'name')} = 'Renamed' where id = $1`, [rowId]);
      await drainQueue('wb_jobs');
      expect(fake.prepared).toHaveLength(1);
      expect(fake.prepared[0].inputs).toEqual({ name: 'Acme' });
      const [h] = await adminSql<{ request_hash: string }>(`select request_hash from public.jobs where run_id = $1 and kind = 'connector'`, [run]);
      expect(h.request_hash).toBe(sha256Canonical({ operation: 'erp.create_vendor', inputs: { name: 'Acme' } }));
    });

    test('an inputsSnapshot that cannot be stored fails the commit with 422 invalid_inputs: no job, no transition (Rev 7b F7)', async () => {
      const wide = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`k${i}`, '$.row.name']));
      const { run, rowId } = await workflowWith({}, wide);
      await adminSql(`update ${await physical()} set ${await pcol(tableId, 'name')} = $2 where id = $1`, [rowId, 'x'.repeat(5000)]);
      const r = await as('alice').post(`/v1/runs/${run}/transitions/approve`).send({ input: {}, confirmWarnings: true });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_inputs');
      expect(await stateOf(run)).toBe('start');
      expect(await ledgerOf(run, 'connector')).toBeUndefined();
    });

    test('a retry after the row changed sends the same inputs and the same request_hash', async () => {
      const { run, rowId } = await workflowWith({ retry: { max: 4, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'fail=1' });
      await approve(run);
      await drainQueue('wb_jobs', { maxRounds: 1 });
      const [first] = await adminSql<{ request_hash: string }>(`select request_hash from public.jobs where run_id = $1 and kind = 'connector'`, [run]);
      await adminSql(`update ${await physical()} set ${await pcol(tableId, 'name')} = 'Renamed' where id = $1`, [rowId]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(fake.prepared.map((c) => c.inputs.name)).toEqual(['Acme', 'Acme']);
      expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'done', attempts: 1 });
      const [again] = await adminSql<{ request_hash: string }>(`select request_hash from public.jobs where run_id = $1 and kind = 'connector'`, [run]);
      expect(again.request_hash).toBe(first.request_hash);
    });

    test('no transaction is open while the upstream call is pending (H1)', async () => {
      const { run } = await workflowWith({}, { erpQuery: 'delayMs=800' });
      await approve(run);
      let idle = -1;
      fake.onPending = async () => {
        await new Promise((r) => setTimeout(r, 300));
        idle = (await adminSql<{ n: number }>(`select count(*)::int n from pg_stat_activity where application_name like 'wb-server%' and state like 'idle in transaction%'`))[0].n;
      };
      await drainQueue('wb_jobs');
      expect(idle).toBe(0);
      expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'done' });
    });

    test('a crash after perform (idempotent): the redelivery re-sends the same key and the write-back happens once', async () => {
      crashAfterPerformOnce('connector');
      const { run, rowId } = await workflowWith();
      await approve(run);
      await drainQueue('wb_jobs');
      await makeDue();
      await drainQueue('wb_jobs');
      const j = await ledgerOf(run, 'connector');
      expect(j.status).toBe('done');
      expect(await erpStats(j.idempotency_key)).toEqual({ calls: 2, created: 1 });
      expect(new Set(fake.prepared.map((c) => c.idempotencyKey)).size).toBe(1);
      expect(await callRows(run)).toHaveLength(1);
      expect(await erpIdOf(rowId)).toMatch(/^ERP-/);
    });

    test('a crash after perform (non-idempotent): reconcile, not a re-send: dead reconcile_failed, one upstream call, on_failure once', async () => {
      crashAfterPerformOnce('connector');
      const { run } = await noteWorkflow('');
      await approve(run);
      await drainQueue('wb_jobs');
      await makeDue();
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await ledgerOf(run, 'connector')).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed' });
      expect(await noteCalls()).toBe(1);
      expect(await stateOf(run)).toBe('erp_sync_failed');
      expect((await notificationsOf('bob', 'action_failed')).filter((n) => n.run_id === run)).toHaveLength(1);
    });

    test('fire_transition: a redelivery after the fallback committed (crash before finish) replays jobs.result and fires once', async () => {
      const { run } = await workflowWith({ retry: { max: 1, backoff: 'fixed', baseSeconds: 1 } }, { erpQuery: 'fail=10' });
      await approve(run);
      crashAfterPerformOnce('fire_transition');
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await stateOf(run)).toBe('erp_sync_failed'); // the pipeline committed inside perform
      await makeDue();
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const [f] = await adminSql<{ status: string; result: { runId?: string } | null }>(`select status, result from public.jobs where run_id = $1 and kind = 'fire_transition'`, [run]);
      expect(f).toMatchObject({ status: 'done', result: { runId: run } });
      expect(await adminSql(`select 1 from run_history where run_id = $1 and kind = 'transition' and transition_key = 'erp_failed'`, [run])).toHaveLength(1);
    });
  });
});

describe('[engine] table-bound forms on a bound run', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let statusColumnId: string;
  let startForm: { formId: string; versionId: string };
  let stepForm: { formId: string; versionId: string };
  let wfId: string;
  const FORM = {
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
    sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields: [{ key: 'amount', type: 'number', required: true }] }],
    actions: [],
  } as never;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    const table = await makeTable(ws, 'alice', 'bound_forms', [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' })]);
    tableId = table.id;
    startForm = await makeForm(ws, { tableId, definition: FORM, publish: true });
    stepForm = await makeForm(ws, { tableId, definition: FORM, publish: true });
    const w = await makeWorkflow(ws, 'alice', {
      key: 'bound_forms_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    wfId = w.workflowId;
    statusColumnId = ((await as('alice').get(`/v1/workflows/${wfId}`)).body as { statusColumnId: string }).statusColumnId;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.workflow_versions set start_form_id = $2, start_form_version_id = $3 where id = $1`, [w.versionId, startForm.formId, startForm.versionId]);
      await c.query(`update public.transitions set form_id = $2, form_version_id = $3 where version_id = $1 and key = 'finish'`, [w.versionId, stepForm.formId, stepForm.versionId]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a start by rowRef and a transition input validate a table-bound form against the stored row (its id is in the form root)', async () => {
    const forms = t.app.get(FormsService);
    const spy = jest.spyOn(forms, 'validateSubmission');
    try {
      const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'Acme', amount: 1 } });
      expect(row.status).toBe(201);
      const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${statusColumnId}`).send({ input: { amount: 5 } });
      expect(started.status).toBe(201);
      expect(spy.mock.calls[0][3]).toMatchObject({ row: { id: row.body.id, name: 'Acme' } });
      const run = (started.body as RunDTO).id;
      const fired = await as('alice').post(`/v1/runs/${run}/transitions/finish`).send({ input: { amount: 6 }, confirmWarnings: true });
      expect(fired.status).toBe(200);
      expect(spy.mock.calls[spy.mock.calls.length - 1][3]).toMatchObject({ row: { id: row.body.id } });
    } finally {
      spy.mockRestore();
    }
  });
});
