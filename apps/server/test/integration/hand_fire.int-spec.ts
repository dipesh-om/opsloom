// Hand-firing an `is_automatic` transition (human decision 1 Oct 2026): normal transition access only skips the wait (the
// state timer), every condition and check still applies; the publish right on the workflow plus a written reason may also force past
// failing blocking checks (never the transition access condition). Both paths are audited (audit_log + a run_history step).
import type { NamedCheck, RunDTO, StateTimerInput, TypeSchema } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { PipelineService } from '../../src/modules/engine/pipeline/pipeline.service';
import { PIPELINE_HOOKS, type PipelineHooks } from '../../src/modules/engine/pipeline/pipeline-hooks';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, toTableMeta, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

const check = (key: string, rule: object): NamedCheck => ({ key, label: key, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity: 'block' });
const num = (): TypeSchema => ({ type: 'number', 'x-wb-type': 'number' });
const timer: StateTimerInput = { key: 'wait', stateKey: 'waiting', afterMinutes: 60, businessHours: false, action: 'fire_transition', transitionKey: 'auto_go', roles: [] };
const states = [
  { key: 'start', name: 'Start', kind: 'initial' as const },
  { key: 'waiting', name: 'Waiting', kind: 'normal' as const },
  { key: 'done', name: 'Done', kind: 'final' as const },
];

describe('[engine] hand-fire of automatic transitions', () => {
  const hooks: PipelineHooks = {};
  afterEach(() => {
    hooks.afterPreCommit = undefined;
  });
  let t: TestApp;
  let ws: string;
  let wf: string;
  let other: string;
  let version: string;

  const fire = (user: SeedUser, runId: string, key: string, body: Record<string, unknown> = { input: {} }) => as(user).post(`/v1/runs/${runId}/transitions/${key}`).send(body);
  const stateOf = async (runId: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const timerStatus = async (runId: string): Promise<string | undefined> => (await adminSql<{ status: string }>(`select status from run_timers where run_id = $1 order by created_at desc limit 1`, [runId]))[0]?.status;
  const history = (runId: string) => adminSql<{ kind: string; actor_id: string | null; transition_key: string | null; note: string | null; steps: { stage: string; key?: string; status: string; message?: string; detail?: Record<string, unknown> }[] | null }>(`select kind, actor_id, transition_key, note, steps from run_history where run_id = $1 order by created_at, id`, [runId]);
  const denials = (runId: string) => adminSql<{ actor_id: string | null; data: Record<string, unknown> }>(`select actor_id, data from audit_log where action = 'denied.run.hand_fire' and target_id = $1`, [runId]);
  const audits = (runId: string) => adminSql<{ actor_id: string | null; data: Record<string, unknown> }>(`select actor_id, data from audit_log where action = 'run.hand_fire' and target_id = $1`, [runId]);

  /** A run resting in `waiting`, its timer pending; no automatic transition fires by itself (they all need input or context the engine never has). */
  const waitingRun = async (go = false): Promise<string> => {
    const r = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {} });
    expect(r.status).toBe(201);
    const id = (r.body as RunDTO).id;
    expect((await fire('alice', id, 'enter')).status).toBe(200);
    expect(await stateOf(id)).toBe('waiting');
    expect(await timerStatus(id)).toBe('pending');
    // set AFTER the move: the engine does not look again, so the transition keeps waiting with its checks now passing
    if (go) await adminSql(`update workflow_runs set context = context || '{"go": true}'::jsonb where id = $1`, [id]);
    return id;
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: PIPELINE_HOOKS, useValue: hooks }] });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member', frank: 'member', gita: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'bob', ['approver']);
    await addRole(ws, 'publisher', []); // can_publish on `hand` (below)
    await addRole(ws, 'otherpub', []); // can_publish on ANOTHER workflow only
    await grantPermissionRole(ws, 'frank', 'manager', ['manage_access']); // the workspace permission that is NOT the force right
    await setRoleKeys(ws, 'carol', ['approver', 'publisher']);
    await setRoleKeys(ws, 'dave', ['publisher']); // may force, but holds no transition role
    await setRoleKeys(ws, 'gita', ['approver', 'otherpub']);
    const w = await makeWorkflow(ws, 'alice', {
      key: 'hand',
      states,
      transitions: [
        { key: 'enter', name: 'Enter', fromStateKey: 'start', toStateKey: 'waiting' },
        // the engine never sees `run.context.go` set at the time it looks; tests flip it afterwards (see `ready`)
        { key: 'auto_go', name: 'Auto go', fromStateKey: 'waiting', toStateKey: 'done', isAutomatic: true, checks: [check('go_ahead', { '==': [{ var: 'run.context.go' }, true] })] },
        { key: 'auto_cond', name: 'Auto cond', fromStateKey: 'waiting', toStateKey: 'done', isAutomatic: true, checks: [check('never', { '==': [1, 2] })] },
        { key: 'auto_form', name: 'Auto form', fromStateKey: 'waiting', toStateKey: 'done', isAutomatic: true, inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { amount: num() }, required: ['amount'] } },
        { key: 'auto_race', name: 'Auto race', fromStateKey: 'waiting', toStateKey: 'done', isAutomatic: true, checks: [check('ready', { '==': [{ var: 'run.context.ready' }, true] })] },
        { key: 'manual_done', name: 'Manual done', fromStateKey: 'waiting', toStateKey: 'done' },
        { key: 'sys_only', name: 'Sys', fromStateKey: 'waiting', toStateKey: 'done', systemOnly: true },
      ],
      timers: [timer],
    });
    wf = w.workflowId;
    version = w.versionId;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(`update public.transitions set allowed_roles = '{approver}' where version_id = $1`, [version]);
      // an access condition no non-owner meets (owners skip roles and condition)
      await c.query(`update public.transitions set condition = '{"==": [1, 2]}'::jsonb where version_id = $1 and key = 'auto_cond'`, [version]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
    const grant = { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false };
    for (const role of ['approver', 'manager', 'otherpub']) expect((await as('alice').put(`/v1/workflows/${wf}/access/${role}`).send(grant)).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${wf}/access/publisher`).send({ ...grant, canPublish: true })).status).toBe(200);
    other = (await makeWorkflow(ws, 'alice', { key: 'hand_other', states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }], transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }] })).workflowId;
    expect((await as('alice').put(`/v1/workflows/${other}/access/otherpub`).send({ ...grant, canPublish: true })).status).toBe(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a person with transition access fires a waiting automatic transition now: timer cancelled, audited, history names the actor', async () => {
    const run = await waitingRun(true);
    const r = await fire('bob', run, 'auto_go');
    expect(r.status).toBe(200);
    expect(r.body.committed).toBe(true);
    expect(await stateOf(run)).toBe('done');
    expect(await timerStatus(run)).toBe('cancelled');
    const h = (await history(run)).at(-1);
    expect(h).toMatchObject({ kind: 'transition', transition_key: 'auto_go', actor_id: SEED.users.bob });
    const step = h?.steps?.find((s) => s.key === 'hand_fire');
    expect(step?.detail).toMatchObject({ hand_fired: true, forced: false, actor: { id: SEED.users.bob, kind: 'user' }, bypassed: [] });
    expect(step?.detail).not.toHaveProperty('reason');
    const a = await audits(run);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: SEED.users.bob, data: { transition: 'auto_go', hand_fired: true, forced: false, bypassed: [] } });
  });

  test('the same person is refused with the usual error when a check fails, or the access condition is not met (nothing written)', async () => {
    const run = await waitingRun();
    const failed = await fire('bob', run, 'auto_go');
    expect(failed.status).toBe(422);
    expect(failed.body).toMatchObject({ code: 'checks_failed' });
    const cond = await fire('bob', run, 'auto_cond');
    expect(cond.status).toBe(403);
    expect(cond.body).toMatchObject({ code: 'transition_condition' });
    expect(await stateOf(run)).toBe('waiting');
    expect(await timerStatus(run)).toBe('pending');
    expect(await audits(run)).toHaveLength(0);
    expect(await history(run)).toHaveLength(2); // start, enter
  });

  test('a user without the transition access gets the usual error (also for system_only, which no one hand-fires)', async () => {
    const run = await waitingRun();
    const noRole = await fire('dave', run, 'auto_go');
    expect(noRole.status).toBe(403);
    expect(noRole.body).toMatchObject({ code: 'transition_role' });
    // erin cannot read the run at all: the same 404 as any manual transition
    const unseen = await fire('erin', run, 'auto_go');
    expect(unseen.status).toBe(404);
    const sys = await fire('alice', run, 'sys_only');
    expect(sys.status).toBe(403);
    expect(sys.body).toMatchObject({ code: 'transition_role', message: 'Only the system runs this transition' });
    expect(await stateOf(run)).toBe('waiting');
  });

  test('automatic transitions are still not listed as available', async () => {
    const run = await waitingRun();
    const keys = ((await as('bob').get(`/v1/runs/${run}/available-transitions`)).body as { key: string }[]).map((x) => x.key);
    expect(keys).not.toContain('auto_go');
  });

  test('publish right + force + reason: past a failing check, 200, audited with the reason and the bypassed checks', async () => {
    const run = await waitingRun();
    const r = await fire('carol', run, 'auto_go', { input: {}, force: { reason: '  Vendor confirmed by phone  ' } });
    expect(r.status).toBe(200);
    expect(await stateOf(run)).toBe('done');
    expect(await timerStatus(run)).toBe('cancelled');
    const a = await audits(run);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({
      actor_id: SEED.users.carol,
      data: { transition: 'auto_go', hand_fired: true, forced: true, reason: 'Vendor confirmed by phone', bypassed: [{ stage: 'checks', key: 'go_ahead', message: 'go_ahead failed' }] },
    });
    const h = (await history(run)).at(-1);
    expect(h?.actor_id).toBe(SEED.users.carol);
    expect(h?.note).toContain('Vendor confirmed by phone');
    expect(h?.steps?.find((s) => s.key === 'hand_fire')?.detail).toMatchObject({ hand_fired: true, forced: true, reason: 'Vendor confirmed by phone', actor: { id: SEED.users.carol }, bypassed: [{ stage: 'checks', key: 'go_ahead' }] });
  });

  test('force never passes the access condition: the normal transition_condition, nothing bypassed or written', async () => {
    const run = await waitingRun();
    for (const body of [{ input: {} }, { input: {}, force: { reason: 'Approved by the CFO' } }]) {
      const r = await fire('carol', run, 'auto_cond', body);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'transition_condition' });
    }
    expect(await stateOf(run)).toBe('waiting');
    expect(await audits(run)).toHaveLength(0);
  });

  test('force passes only blocking checks: the owner (who skips the condition) is forced past a check, listed as the only bypass', async () => {
    const run = await waitingRun();
    const r = await fire('alice', run, 'auto_cond', { input: {}, force: { reason: 'Owner override' } });
    expect(r.status).toBe(200);
    const [a] = await audits(run);
    expect((a.data.bypassed as { stage: string; key: string }[]).map((b) => `${b.stage}.${b.key}`)).toEqual(['checks.never']);
  });

  test('force never passes the roles: a publisher without the transition role is refused transition_role', async () => {
    const run = await waitingRun();
    const r = await fire('dave', run, 'auto_go', { input: {}, force: { reason: 'Because I can' } });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'transition_role' });
    expect(await stateOf(run)).toBe('waiting');
    expect(await audits(run)).toHaveLength(0);
  });

  test('force without a reason, with a blank or oversized reason, or a bare reason is 422 validation_failed', async () => {
    const run = await waitingRun();
    for (const body of [
      { input: {}, force: {} },
      { input: {}, force: { reason: '   ' } },
      { input: {}, force: { reason: 'x'.repeat(2001) } },
      { input: {}, reason: 'no force' },
      { input: {}, force: true },
    ]) {
      const r = await fire('carol', run, 'auto_go', body);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'validation_failed' });
    }
    expect(await stateOf(run)).toBe('waiting');
  });

  test('a force payload from anyone without the publish right on THIS workflow is 403 missing_permission (dry run too), audited as denied', async () => {
    // bob: only the transition role; frank: manage_access only; gita: can_publish on another workflow
    for (const [user, who] of [['bob', SEED.users.bob], ['frank', SEED.users.frank], ['gita', SEED.users.gita]] as const) {
      const run = await waitingRun(true);
      for (const dryRun of [false, true]) {
        const r = await fire(user, run, 'auto_go', { input: {}, force: { reason: 'please' }, dryRun });
        expect(r.status).toBe(403);
        expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'publish_workflows' } });
      }
      expect(await stateOf(run)).toBe('waiting');
      expect(await audits(run)).toHaveLength(0);
      const d = await denials(run);
      expect(d).toHaveLength(2);
      expect(d[0]).toMatchObject({ actor_id: who, data: { transition: 'auto_go' } });
      expect(JSON.stringify(d)).not.toContain('please');
    }
  });

  test('a role with can_publish on this workflow may force; admins and publish_workflows holders do too', async () => {
    const run = await waitingRun();
    expect((await fire('carol', run, 'auto_go', { input: {}, force: { reason: 'publisher role' } })).status).toBe(200);
    const run2 = await waitingRun();
    expect((await fire('alice', run2, 'auto_go', { input: {}, force: { reason: 'owner' } })).status).toBe(200);
  });

  test('a hand-fire refuses non-empty input (422 validation_failed): automatic transitions are designed for {}', async () => {
    const run = await waitingRun(true);
    for (const body of [{ input: { go: true } }, { input: { go: true }, force: { reason: 'try' } }]) {
      const r = await fire('carol', run, 'auto_go', body);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'validation_failed' });
      expect(r.body.message).toMatch(/input/i);
    }
    expect(await stateOf(run)).toBe('waiting');
  });

  test('force applies to automatic transitions only: on an ordinary transition it is 422', async () => {
    const run = await waitingRun();
    const r = await fire('alice', run, 'manual_done', { input: {}, force: { reason: 'nope' } });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'validation_failed' });
    expect(await stateOf(run)).toBe('waiting');
  });

  test('a forced fire still refuses invalid input (422 type_mismatch, same as unforced) and writes nothing', async () => {
    const run = await waitingRun();
    const plain = await fire('carol', run, 'auto_form', { input: {} });
    const forced = await fire('carol', run, 'auto_form', { input: {}, force: { reason: 'try' } });
    expect(plain.status).toBe(422);
    expect(forced.status).toBe(422);
    expect(forced.body.code).toBe(plain.body.code);
    expect((await fire('carol', run, 'auto_form', { input: {}, force: { reason: 'try' } })).status).toBe(422);
    expect(await stateOf(run)).toBe('waiting');
    expect(await audits(run)).toHaveLength(0);
  });

  test('a forced fire still refuses a stale row version (409 row_changed)', async () => {
    const table = await makeTable(ws, 'alice', 'hand_rows', [colReq('text', { key: 'name' })]);
    const bound = await makeWorkflow(ws, 'alice', {
      key: 'hand_bound',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 'auto_stale', name: 'Auto', fromStateKey: 'start', toStateKey: 'done', isAutomatic: true, checks: [check('never', { '==': [1, 2] })] }],
      binding: { tableId: table.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    const row = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'Acme' } });
    expect(row.status).toBe(201);
    const wfDto = (await as('alice').get(`/v1/workflows/${bound.workflowId}`)).body as { statusColumnId: string };
    const run = ((await as('alice').post(`/v1/tables/${table.id}/rows/${row.body.id}/runs/${wfDto.statusColumnId}`).send({ input: {} })).body as RunDTO).id;
    const meta = await toTableMeta(table);
    const rowVersion = async (): Promise<number> => Number((await adminSql<{ version: string }>(`select version from "${meta.schema}"."${meta.physicalName}" where id = $1`, [row.body.id]))[0].version);
    const seen = await rowVersion();
    const bump = await as('alice').patch(`/v1/tables/${table.id}/rows/${row.body.id}`).send({ values: { name: 'Acme 2' }, expectedVersion: seen });
    expect(bump.status).toBe(200);
    const r = await fire('alice', run, 'auto_stale', { input: {}, expectedVersion: seen, force: { reason: 'stale on purpose' } });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'row_changed' });
    expect(await stateOf(run)).toBe('start');
    // with the current version the forced fire goes through
    const current = await rowVersion();
    expect((await fire('alice', run, 'auto_stale', { input: {}, expectedVersion: current, force: { reason: 'now fresh' } })).status).toBe(200);
  });

  test('dry run: reports what would be skipped or bypassed, commits and audits nothing', async () => {
    const run = await waitingRun();
    const plain = await fire('bob', run, 'auto_go', { input: {}, dryRun: true });
    expect(plain.status).toBe(200);
    expect(plain.body.committed).toBe(false);
    expect(plain.body.steps.some((s: { stage: string; status: string }) => s.stage === 'checks' && s.status === 'failed')).toBe(true);
    const forced = await fire('carol', run, 'auto_go', { input: {}, force: { reason: 'what if' }, dryRun: true });
    expect(forced.status).toBe(200);
    expect(forced.body.committed).toBe(false);
    const step = forced.body.steps.find((s: { key?: string }) => s.key === 'hand_fire');
    expect(step.detail).toMatchObject({ forced: true, reason: 'what if', bypassed: [{ stage: 'checks', key: 'go_ahead' }] });
    expect(forced.body.steps.some((s: { stage: string; status: string }) => s.stage === 'checks' && s.status === 'failed')).toBe(false);
    expect(await stateOf(run)).toBe('waiting');
    expect(await timerStatus(run)).toBe('pending');
    expect(await audits(run)).toHaveLength(0);
    expect(await history(run)).toHaveLength(2);
  });

  test('a race with the automatic path fires once: the automatic move commits between the hand-fire checks and its commit', async () => {
    const run = await waitingRun();
    await adminSql(`update workflow_runs set context = context || '{"ready": true}'::jsonb where id = $1`, [run]);
    const svc = t.app.get(PipelineService);
    const sys: TenantContext = { workspaceId: ws, requestId: 'hand-race', actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
    let raced = false;
    hooks.afterPreCommit = async () => {
      if (raced) return;
      raced = true;
      await svc.runAutomatic(sys, run);
    };
    const r = await fire('bob', run, 'auto_race');
    expect(raced).toBe(true);
    expect(r.status).toBe(409); // the run moved: the hand-fire finds the transition no longer available, it does not fire twice
    expect(await stateOf(run)).toBe('done');
    const moves = (await history(run)).filter((h) => h.transition_key === 'auto_race');
    expect(moves).toHaveLength(1);
    expect(moves[0].actor_id).toBeNull(); // the automatic path won
    expect(await audits(run)).toHaveLength(0);
  });

  test('two hand-fires at once fire once', async () => {
    const run = await waitingRun(true);
    const rs = await Promise.all([fire('bob', run, 'auto_go'), fire('carol', run, 'auto_go')]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status !== 200).every((r) => r.status === 409)).toBe(true);
    expect((await history(run)).filter((h) => h.transition_key === 'auto_go')).toHaveLength(1);
    expect(await audits(run)).toHaveLength(1);
  });
});
