// Track D Tasks 16 and 16b: state timers (schedule on entry, cancel on leaving), the due sweep, the timer job, business
// hours, escalation notices and the signal URL of a waiting state. The webhook route that a signal callback posts to belongs
// to the trigger routes (its own task); here the URL is asserted, and the callback's fire is `SignalFireAdapter`'s.
import type { RunDTO, StateTimerInput, WorkflowGraphDTO } from '@wb/types';
import { addBusinessMinutes, DEFAULT_BUSINESS_CALENDAR } from '../../src/modules/engine/timers/business-hours';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { SEED } from '../support/tokens';
import { addRole, dropCreatedWorkspaces, makeWorkflow, makeWorkspace, setRoleKeys, suspend } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { redeliverAbandoned } from '../support/outbox';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { PipelineService } from '../../src/modules/engine/pipeline/pipeline.service';
import { handlerFor } from '../../src/modules/engine/jobs/engine-job-runner';

const timer = (over: Partial<StateTimerInput> = {}): StateTimerInput => ({
  key: 't1',
  stateKey: 'review',
  afterMinutes: 60,
  businessHours: false,
  action: 'fire_transition',
  transitionKey: 'escalate',
  roles: [],
  ...over,
});

describe('[engine] timers and waits', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;

  const graph = (timers: StateTimerInput[]) => ({
    key: `timers_${++n}`,
    states: [
      { key: 'review', name: 'Review', kind: 'initial' as const },
      { key: 'escalated', name: 'Escalated', kind: 'normal' as const },
      { key: 'approved', name: 'Approved', kind: 'final' as const },
    ],
    transitions: [
      { key: 'escalate', name: 'Escalate', fromStateKey: 'review', toStateKey: 'escalated' },
      { key: 'approve', name: 'Approve', fromStateKey: 'review', toStateKey: 'approved' },
    ],
    timers,
  });
  const start = async (timers: StateTimerInput[]): Promise<{ run: string; workflowId: string; versionId: string }> => {
    const w = await makeWorkflow(ws, 'alice', graph(timers));
    const r = await as('alice').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: {} });
    expect(r.status).toBe(201);
    return { run: (r.body as RunDTO).id, ...w };
  };
  const stateOf = async (run: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [run]))[0].key;
  const timerRows = (run: string) => adminSql<{ id: string; status: string; due_at: Date; created_at: Date; key: string }>(`select rt.id, rt.status, rt.due_at, rt.created_at, st.key from run_timers rt join state_timers st on st.id = rt.timer_id where rt.run_id = $1 order by rt.created_at, rt.id`, [run]);
  const timerStatus = async (run: string): Promise<string> => (await timerRows(run))[0].status;
  const kindsOf = async (run: string): Promise<string[]> => (await adminSql<{ kind: string }>(`select kind from run_history where run_id = $1 order by created_at, id`, [run])).map((x) => x.kind);
  const dueNow = (run: string) => adminSql(`update run_timers set due_at = now() - interval '1 minute' where run_id = $1 and status = 'pending'`, [run]);
  const sweep = async (): Promise<number> => (await adminSql<{ n: number }>(`select private.enqueue_due_timers() n`))[0].n;
  const approve = async (run: string) => expect((await as('alice').post(`/v1/runs/${run}/transitions/approve`).send({ input: {} })).status).toBe(200);
  const queued = async (): Promise<number> => Number((await adminSql<{ c: string }>(`select count(*) c from public.queue_outbox where queue = 'wb_jobs' and state in ('pending', 'dispatched') and message->>'workspaceId' = $1`, [ws]))[0].c);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'bob', ['approver']);
    await setRoleKeys(ws, 'dave', ['approver']);
    await suspend(ws, 'dave');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('entering a state schedules its timer; leaving cancels it', async () => {
    const { run } = await start([timer()]);
    const [row] = await timerRows(run);
    expect(row.status).toBe('pending');
    expect(row.key).toBe('t1');
    expect(row.due_at.getTime() - row.created_at.getTime()).toBe(60 * 60_000);
    await approve(run);
    expect(await timerStatus(run)).toBe('cancelled');
  });

  test('the timers step of a move records the real outcome (scheduled count, or skipped without timers)', async () => {
    const stepOf = async (run: string, _t: string) =>
      (await adminSql<{ steps: { stage: string; status: string; message?: string }[] }>(`select steps from run_history where run_id = $1 and kind = 'transition' order by created_at desc limit 1`, [run]))[0].steps.find((x) => x.stage === 'timers');
    const w = await makeWorkflow(ws, 'alice', { ...graph([timer({ stateKey: 'escalated', transitionKey: 'approve2' }), timer({ key: 't2', stateKey: 'escalated', transitionKey: 'approve2' })]), transitions: [
      { key: 'escalate', name: 'Escalate', fromStateKey: 'review', toStateKey: 'escalated' },
      { key: 'approve2', name: 'Approve', fromStateKey: 'escalated', toStateKey: 'approved' },
    ] });
    const run = ((await as('alice').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: {} })).body as RunDTO).id;
    expect((await as('alice').post(`/v1/runs/${run}/transitions/escalate`).send({ input: {} })).status).toBe(200);
    expect(await stepOf(run, 'escalate')).toMatchObject({ status: 'passed', message: '2 timers scheduled' });
    expect((await as('alice').post(`/v1/runs/${run}/transitions/approve2`).send({ input: {} })).status).toBe(200);
    expect(await stepOf(run, 'approve2')).toMatchObject({ status: 'skipped', message: 'no timers' });
  });

  test('a business-hours timer is due at addBusinessMinutes in the workspace time zone', async () => {
    await adminSql(`update workspaces set settings = settings || '{"timezone":"Asia/Kolkata"}'::jsonb where id = $1`, [ws]);
    try {
      const { run } = await start([timer({ afterMinutes: 45, businessHours: true })]);
      const [row] = await timerRows(run);
      expect(row.due_at.toISOString()).toBe(addBusinessMinutes(row.created_at, 45, DEFAULT_BUSINESS_CALENDAR, 'Asia/Kolkata').toISOString());
      // a workspace calendar wins over the default one
      await adminSql(`update workspaces set settings = settings || '{"businessHours":{"days":[1,2,3,4,5,6,7],"start":"00:00","end":"23:59"}}'::jsonb where id = $1`, [ws]);
      const [second] = await timerRows((await start([timer({ afterMinutes: 45, businessHours: true })])).run);
      const cal = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' };
      expect(second.due_at.toISOString()).toBe(addBusinessMinutes(second.created_at, 45, cal, 'Asia/Kolkata').toISOString());
    } finally {
      await adminSql(`update workspaces set settings = settings - 'timezone' - 'businessHours' where id = $1`, [ws]);
    }
  });

  test('a due fire_transition timer escalates the run (time-shifted)', async () => {
    const { run } = await start([timer()]);
    await dueNow(run);
    expect(await sweep()).toBe(1);
    await drainQueue('wb_jobs');
    expect(await stateOf(run)).toBe('escalated');
    expect(await kindsOf(run)).toContain('timer');
    expect(await timerStatus(run)).toBe('fired');
  });

  test('a due timer whose run already left the state does nothing', async () => {
    const { run } = await start([timer()]);
    await dueNow(run);
    await approve(run); // the move cancels the pending timer before the sweep sees it
    expect(await sweep()).toBe(0);
    await drainQueue('wb_jobs');
    expect(await timerStatus(run)).toBe('cancelled');
    expect(await stateOf(run)).toBe('approved');
    expect(await kindsOf(run)).not.toContain('timer');
  });

  test('an enqueued timer is cancelled when the run moves before the job runs', async () => {
    const { run } = await start([timer()]);
    await dueNow(run);
    expect(await sweep()).toBe(1);
    expect(await timerStatus(run)).toBe('enqueued');
    await approve(run);
    expect(await timerStatus(run)).toBe('cancelled');
    await drainQueue('wb_jobs');
    expect(await timerStatus(run)).toBe('cancelled');
    expect(await stateOf(run)).toBe('approved');
    expect(await kindsOf(run)).not.toContain('timer');
  });

  test('a job that arrives after the run moved (timer still enqueued) is a no-op that cancels the timer', async () => {
    const { run } = await start([timer()]);
    await dueNow(run);
    expect(await sweep()).toBe(1);
    // the run moves without the hook cancelling (a direct write stands in for a move that raced the job)
    await adminSql(`update workflow_runs set current_state_id = (select id from states where version_id = workflow_runs.version_id and key = 'escalated') where id = $1`, [run]);
    await drainQueue('wb_jobs');
    expect(await timerStatus(run)).toBe('cancelled');
    expect(await stateOf(run)).toBe('escalated');
    expect(await kindsOf(run)).not.toContain('timer');
  });

  test('a timer whose transition fails permanently is cancelled and its job finishes (not left enqueued)', async () => {
    const g = graph([timer()]);
    g.transitions[0] = { ...g.transitions[0], checks: [{ key: 'never', label: 'never', rule: { '==': [1, 2] }, message: 'never', severity: 'block' }] } as (typeof g.transitions)[0];
    const w = await makeWorkflow(ws, 'alice', g);
    const run = ((await as('alice').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: {} })).body as RunDTO).id;
    await dueNow(run);
    expect(await sweep()).toBe(1);
    await drainQueue('wb_jobs');
    expect(await timerStatus(run)).toBe('cancelled');
    expect(await stateOf(run)).toBe('review');
    expect(await adminSql(`select 1 from jobs where idempotency_key = 'timer:' || $1 and status = 'done'`, [(await timerRows(run))[0].id])).toHaveLength(1);
  });

  test('a timer naming a transition that does not leave its state is cancelled, not retried until the job dies', async () => {
    const g = graph([timer({ transitionKey: 'later' })]);
    g.transitions.push({ key: 'later', name: 'Later', fromStateKey: 'escalated', toStateKey: 'approved' });
    const w = await makeWorkflow(ws, 'alice', g);
    const run = ((await as('alice').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: {} })).body as RunDTO).id;
    await dueNow(run);
    expect(await sweep()).toBe(1);
    await drainQueue('wb_jobs');
    expect(await timerStatus(run)).toBe('cancelled');
    expect(await stateOf(run)).toBe('review');
  });

  test('two overlapping sweeps enqueue one job and one message', async () => {
    const { run } = await start([timer()]);
    await dueNow(run);
    const before = await queued();
    const [a, b] = await Promise.all([sweep(), sweep()]);
    expect(a + b).toBe(1);
    expect(await queued()).toBe(before + 1);
    await drainQueue('wb_jobs');
    expect(await stateOf(run)).toBe('escalated');
  });

  describe('[engine] the timer job in three phases (Task 13b)', () => {
    // the job runs the handler the engine registry holds (process-global, a different instance than t.app.get(TimerHandler)), so spy on ITS pipeline
    const livePipeline = (): PipelineService => (handlerFor('timer') as unknown as { pipeline: PipelineService }).pipeline;
    const timerJob = async (run: string) => (await adminSql<{ status: string; result: Record<string, unknown> | null }>(`select status, result from jobs where kind = 'timer' and idempotency_key = 'timer:' || $1`, [(await timerRows(run))[0].id]))[0];
    const crashAfterPerformOnce = (): void => {
      let armed = true;
      t.app.get(JobsRunner).testHooks.beforeFinish = async (msg) => {
        if (armed && msg.kind === 'timer') {
          armed = false;
          throw new Error('ProcessCrash');
        }
      };
    };
    afterEach(() => {
      delete t.app.get(JobsRunner).testHooks.beforeFinish;
      jest.restoreAllMocks();
    });

    test('no transaction is open while the timer fires the transition (H1)', async () => {
      const { run } = await start([timer()]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      const pipeline = livePipeline() as unknown as { commit: (...a: unknown[]) => Promise<unknown> };
      const original = pipeline.commit.bind(pipeline);
      let idle = -1;
      let calls = 0;
      jest.spyOn(pipeline, 'commit').mockImplementation(async (...a: unknown[]) => {
        calls++;
        idle = (await adminSql<{ n: number }>(`select count(*)::int n from pg_stat_activity where application_name like 'wb-server%' and state like 'idle in transaction%'`))[0].n;
        return original(...a);
      });
      await drainQueue('wb_jobs');
      expect(calls).toBeGreaterThan(0);
      expect(idle).toBe(0);
      expect(await stateOf(run)).toBe('escalated');
      expect(await timerStatus(run)).toBe('fired');
      expect(await timerJob(run)).toMatchObject({ status: 'done', result: { fired: true } });
    });

    test('a crash between perform and finish: the redelivery replays jobs.result, fires once and marks the timer fired', async () => {
      const { run } = await start([timer()]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      crashAfterPerformOnce();
      await drainQueue('wb_jobs', { maxRounds: 1 }); // abandoned before finish: the row stays dispatched until the repair replays it
      expect(await stateOf(run)).toBe('escalated'); // the pipeline committed inside perform
      expect((await timerJob(run)).status).not.toBe('done'); // finish never ran
      await redeliverAbandoned('wb_jobs');
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await timerJob(run)).toMatchObject({ status: 'done', result: { fired: true } });
      expect(await timerStatus(run)).toBe('fired');
      expect((await kindsOf(run)).filter((k) => k === 'timer')).toHaveLength(1);
    });

    test('a redelivery after the fire committed does not fire twice (the pipeline is asked, the move happens once)', async () => {
      const { run } = await start([timer()]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      crashAfterPerformOnce();
      await drainQueue('wb_jobs', { maxRounds: 1 }); // abandoned before finish: the row stays dispatched until the repair replays it
      const pipeline = livePipeline() as unknown as { commit: (...a: unknown[]) => Promise<unknown> };
      const spy = jest.spyOn(pipeline, 'commit');
      await redeliverAbandoned('wb_jobs');
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(spy).not.toHaveBeenCalled();
      expect(await timerStatus(run)).toBe('fired');
      expect((await kindsOf(run)).filter((k) => k === 'timer')).toHaveLength(1);
    });

    test('a timer whose run left its state before the job ran is cancelled and the pipeline is never asked', async () => {
      const { run } = await start([timer()]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      await adminSql(`update workflow_runs set current_state_id = (select id from states where version_id = workflow_runs.version_id and key = 'escalated') where id = $1`, [run]);
      const pipeline = livePipeline();
      const spy = jest.spyOn(pipeline, 'fire');
      await drainQueue('wb_jobs');
      expect(spy).not.toHaveBeenCalled();
      expect(await timerStatus(run)).toBe('cancelled');
      expect(await timerJob(run)).toMatchObject({ status: 'done', result: { fired: false, skipped: 'left_state' } });
    });

    test('a stale in-flight timer job (reconcile_jobs) is performed again and fires, not dead-lettered', async () => {
      const { run } = await start([timer()]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      const id = (await timerRows(run))[0].id;
      // replica role: skip the updated_at trigger so the job looks idle for 10 minutes
      await adminSql(`begin; set local session_replication_role = replica; update jobs set phase = 'in_flight', attempt = 1, updated_at = now() - interval '10 minutes' where kind = 'timer' and idempotency_key = 'timer:${id}'; commit;`);
      await adminSql(`select private.reconcile_jobs()`);
      expect((await adminSql<{ phase: string }>(`select phase from jobs where kind = 'timer' and idempotency_key = 'timer:' || $1`, [(await timerRows(run))[0].id]))[0].phase).toBe('reconcile');
      await drainQueue('wb_jobs');
      expect(await stateOf(run)).toBe('escalated');
      expect(await timerStatus(run)).toBe('fired');
      expect(await timerJob(run)).toMatchObject({ status: 'done', result: { fired: true } });
    });

    test('a timer whose job dies (retries exhausted) is settled, never left enqueued', async () => {
      const { run } = await start([timer()]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      await adminSql(`update jobs set max_attempts = 1 where kind = 'timer' and idempotency_key = 'timer:' || $1`, [(await timerRows(run))[0].id]);
      jest.spyOn(livePipeline(), 'fire').mockRejectedValue(new Error('upstream down'));
      await drainQueue('wb_jobs');
      expect((await timerJob(run)).status).toBe('dead');
      expect(await timerStatus(run)).toBe('cancelled');
      expect(await stateOf(run)).toBe('review');
    });

    test('no lock on the timer row is held while the pipeline fires (a lock there would deadlock the fire cancelling it)', async () => {
      const { run } = await start([timer()]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      const pipeline = livePipeline();
      const original = pipeline.fire.bind(pipeline);
      let lockable = false;
      jest.spyOn(pipeline, 'fire').mockImplementation(async (...a: Parameters<PipelineService['fire']>) => {
        // perform is running: NOWAIT fails at once if any transaction still holds the timer row
        await adminSql(`select id from run_timers where run_id = $1 for update nowait`, [run]);
        lockable = true;
        return original(...a);
      });
      await drainQueue('wb_jobs');
      expect(lockable).toBe(true);
      expect(await timerStatus(run)).toBe('fired');
    });
  });

  test('escalate timers notify the roles with kind escalation, notify timers with kind notify (active members only)', async () => {
    const { run } = await start([
      timer({ key: 'esc', afterMinutes: 30, action: 'escalate', transitionKey: null, roles: ['approver'] }),
      timer({ key: 'nfy', afterMinutes: 30, action: 'notify', transitionKey: null, roles: ['approver'] }),
    ]);
    await dueNow(run);
    expect(await sweep()).toBe(2);
    await drainQueue('wb_jobs');
    const notes = await adminSql<{ kind: string; user_id: string; link: string }>(`select kind, user_id, link from notifications where run_id = $1 order by kind`, [run]);
    expect(notes.map((x) => x.kind)).toEqual(['escalation', 'notify']);
    expect(new Set(notes.map((x) => x.user_id)).size).toBe(1); // bob; dave is suspended
    expect(notes[0].link).toContain(run);
    expect((await timerRows(run)).map((x) => x.status)).toEqual(['fired', 'fired']);
    expect(await stateOf(run)).toBe('review'); // the run stays where it is
    expect((await kindsOf(run)).filter((k) => k === 'timer')).toHaveLength(2);
  });

  describe('[workflows] channel of a notify / escalate timer', () => {
    const runTimerIds = async (run: string) => (await timerRows(run)).map((x) => x.id);

    test('channel email mails each active recipient once (verified address, per-timer key) and writes no in-app notice; the timer is fired', async () => {
      const { run } = await start([timer({ key: 'mail', afterMinutes: 30, action: 'escalate', transitionKey: null, roles: ['approver'], channel: 'email' })]);
      await dueNow(run);
      expect(await sweep()).toBe(1);
      await drainQueue('wb_jobs');
      const [rt] = await runTimerIds(run);
      const mails = await adminSql<{ idempotency_key: string; status: string; message: { to?: string; subject?: string } | null }>(
        `select idempotency_key, status, message from public.notification_deliveries where workspace_id = $1 and purpose = 'workflow.notify' and idempotency_key like $2`,
        [ws, `${rt}:%`],
      );
      expect(mails).toHaveLength(1); // bob; dave is suspended
      expect(mails[0].idempotency_key).toBe(`${rt}:${SEED.users.bob}:email`);
      expect(mails[0].message?.subject).toContain('is overdue');
      expect(await adminSql(`select 1 from notifications where run_id = $1`, [run])).toHaveLength(0);
      expect(await timerStatus(run)).toBe('fired');
    });

    test('a new draft copies the channel of the published timers', async () => {
      const { workflowId } = await start([timer({ key: 'cl', action: 'notify', transitionKey: null, roles: ['approver'], channel: 'email' })]);
      const d = await as('alice').post(`/v1/workflows/${workflowId}/draft`).send({});
      expect(d.status).toBe(200);
      const g = (await as('alice').get(`/v1/workflow-versions/${d.body.id}`)).body as WorkflowGraphDTO;
      expect(g.timers.map((x) => [x.key, x.channel])).toEqual([['cl', 'email']]);
    });

    test('the default stays in-app; the API stores, patches (an omitted channel is kept) and refuses an unknown channel', async () => {
      const { versionId } = await start([timer({ key: 'plain', action: 'notify', transitionKey: null, roles: ['approver'] })]);
      const g = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as WorkflowGraphDTO;
      expect(g.timers.find((x) => x.key === 'plain')?.channel).toBe('in_app');
      const w = await makeWorkflow(ws, 'alice', graph([]));
      const draft = { version: (await as('alice').post(`/v1/workflows/${w.workflowId}/draft`).send({})).body as { id: string } };
      const body = { key: 'api', stateKey: 'review', afterMinutes: 10, businessHours: false, action: 'notify', transitionKey: null, roles: ['approver'] };
      const made = await as('alice').post(`/v1/workflow-versions/${draft.version.id}/timers`).send({ ...body, channel: 'email' });
      expect(made.status).toBe(201);
      expect(made.body.channel).toBe('email');
      const kept = await as('alice').patch(`/v1/timers/${made.body.id}`).send({ afterMinutes: 20 });
      expect(kept.status).toBe(200);
      expect(kept.body).toMatchObject({ afterMinutes: 20, channel: 'email' });
      expect((await as('alice').patch(`/v1/timers/${made.body.id}`).send({ channel: 'in_app' })).body.channel).toBe('in_app');
      expect((await as('alice').patch(`/v1/timers/${made.body.id}`).send({ channel: 'sms' })).status).toBe(422);
      expect((await as('alice').post(`/v1/workflow-versions/${draft.version.id}/timers`).send({ ...body, key: 'api2', channel: 'whatsapp' })).status).toBe(422);
      await adminSql(`update public.state_timers set channel = 'email' where id = $1`, [made.body.id]);
      expect(await adminSql(`select 1 from public.state_timers where id = $1 and channel = 'email'`, [made.body.id])).toHaveLength(1);
      await expect(adminSql(`update public.state_timers set channel = 'sms' where id = $1`, [made.body.id])).rejects.toThrow(/state_timers_channel_check/);
    });
  });

  test('a waiting state exposes the signal URL of the enabled signal webhook that leaves it', async () => {
    const { workflowId, versionId } = await start([]);
    const [inv] = await adminSql<{ id: string }>(
      `insert into invokers (workspace_id, workflow_id, kind, mode, signal_transition_key, enabled) values ($1, $2, 'webhook', 'signal', 'approve', true) returning id`,
      [ws, workflowId],
    );
    await adminSql(`insert into invokers (workspace_id, workflow_id, kind, mode, signal_transition_key, enabled) values ($1, $2, 'webhook', 'signal', 'escalate', false)`, [ws, workflowId]);
    const urlOf = async (state: string): Promise<string | null> => {
      const g = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as WorkflowGraphDTO;
      return g.states.find((s) => s.key === state)?.signalUrl ?? null;
    };
    expect(await urlOf('review')).toBe(`${process.env.PLATFORM_PUBLIC_URL}/v1/invokers/${inv.id}/webhook`);
    expect(await urlOf('escalated')).toBeNull();
    expect(await urlOf('approved')).toBeNull();
    await adminSql(`update invokers set enabled = false where id = $1`, [inv.id]);
    expect(await urlOf('review')).toBeNull();
  });
});
