import { createHash } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { isUuid, opsRunLink } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { failureOf, permanent } from '../automation/handlers/support';
import { NOTIFICATIONS, type NotificationPort } from '../automation/notification.port';
import { isReconcile, type PerformContext } from '../../jobs/three-phase';
import { type EngineJobContext, type EnginePrepared, JobFailure, registerEngineHandler, type ThreePhaseHandler } from '../jobs/engine-job-runner';
import type { JobRow } from '../jobs/engine-jobs.service';
import { NotificationDeliveryService } from '../../integrations/delivery/delivery.service';
import { sendEmails } from '../../integrations/delivery/send-emails';
import { PipelineService } from '../pipeline/pipeline.service';

interface TimerFacts {
  runId: string;
  status: string;
  action: string;
  key: string;
  transitionKey: string | null;
  roles: string[];
  channel: string;
  stateId: string;
  stateName: string;
  workflowName: string;
  runStatus: string;
  runStateId: string | null;
  lockVersion: number;
}

/** What `prepare` decided; `perform` and `finish` only read it (perform gets nothing else, finish gets perform's result). */
type TimerRequest =
  | { kind: 'skip'; result: Record<string, unknown> }
  | { kind: 'notice'; runTimerId: string; runId: string; stateId: string }
  | { kind: 'fire'; runTimerId: string; runId: string; stateId: string; key: string; transitionKey: string; lockVersion: number; finalAttempt: boolean; workspaceId: string; job: { id: string; idempotencyKey: string } };
type TimerPrepared = EnginePrepared & { request: TimerRequest };
/** `perform`'s outcome, everything `finish` needs to settle the timer (`finish` has no `prepared`). */
type TimerPerformed =
  | { kind: 'skip'; result: Record<string, unknown> }
  | { kind: 'notice'; runTimerId: string; runId: string; stateId: string }
  | { kind: 'fired'; runTimerId: string }
  | { kind: 'refused'; runTimerId: string; runId: string; stateId: string; key: string; lockVersion: number; code: string; message: string }
  | { kind: 'permanent'; runTimerId: string; message: string };

/**
 * The `timer` job (Task 16, payload `{runTimerId, runId, timerId}` written by `private.enqueue_due_timers()`, Task 16b).
 * A timer whose row is already `fired`/`cancelled`, whose run is no longer running or whose run has left the timer's state is
 * marked `cancelled` and does nothing (a timer racing a user transition never fires from the wrong state). Otherwise
 * `fire_transition` fires the configured transition (`PipelineService.fire`, trigger `timer`, the key is the grant), `notify` and
 * `escalate` write `notify` / `escalation` notifications to the active members holding one of `roles`; the timer becomes `fired`
 * and a notice-only timer leaves a `timer` history row (a fired transition leaves its own).
 *
 * THREE-PHASE (Task 13b, H1), `idempotent: true`:
 * - `prepare(tx)` locks the timer row (`for update`) and re-checks that the work still applies (row live, run running and still in
 *   the timer's state); a timer that no longer applies is settled `cancelled` right there and `perform` does nothing. The
 *   runner has already locked the `jobs` row. This transaction COMMITS before `perform`, so no lock survives it.
 * - `perform` calls `PipelineService.fire(..., {job})` with NO transaction open (a `notify`/`escalate` timer makes no external
 *   call and does its writes in `finish`). `fire` moves the run in its own transaction; that move cancels the run's live
 *   timers (an UPDATE of this very timer row) and, given `job`, writes `jobs.result` in the same commit.
 * - `finish(tx)` locks the timer row again, re-reads the facts and settles it: `fired` for a fire that committed, `cancelled`
 *   for a run that moved on, the notice writes for `notify`/`escalate`.
 *
 * Why no lock is held across `perform`: the move cancels this timer's row, so a `for update` taken in `prepare` and kept open
 * would make `fire` wait for the job transaction that is waiting for `fire` (a deadlock). Hence the lock exists only inside
 * `prepare` and `finish`, whose transactions are separate and short; the state of the run is re-checked under the lock in
 * `finish` too. Lock order everywhere is `jobs` row then timer row (the commit of `fire` takes the same order).
 * `expectedLockVersion` makes a fire against a run that moved between `prepare` and the move a `409 conflict`, which is a
 * finished timer, not a failure.
 *
 * Redelivery: the fire's commit wrote `jobs.result` (and cancelled this timer). A redelivered `prepare` sees `jobs.result`, skips
 * the "is it still live" check (the fire's own move made it look stale), `perform` asks `fire` again, which finds the result and
 * replays it without evaluating or moving, and `finish` marks the timer `fired`. It never fires twice.
 */
@Injectable()
export class TimerHandler implements ThreePhaseHandler, OnModuleInit {
  constructor(
    private readonly pipeline: PipelineService,
    @Inject(NOTIFICATIONS) private readonly notifications: NotificationPort,
    private readonly delivery: NotificationDeliveryService,
  ) {}

  onModuleInit(): void {
    registerEngineHandler('timer', this);
  }

  async prepare(tx: Transaction<DB>, job: JobRow): Promise<TimerPrepared> {
    const ws = job.workspaceId;
    const p = job.payload;
    if (typeof p.runTimerId !== 'string' || !isUuid(p.runTimerId)) throw permanent('The timer job names no run timer.');
    if (typeof p.runId !== 'string' || !isUuid(p.runId)) throw permanent('The timer job names no run.');
    const timerId = p.runTimerId;
    const runId = p.runId;
    const prepared = (request: TimerRequest): TimerPrepared => ({
      idempotencyKey: job.idempotencyKey,
      requestHash: createHash('sha256').update(JSON.stringify({ runTimerId: timerId, runId })).digest('hex'),
      idempotent: true,
      request,
    });
    const skip = (result: Record<string, unknown>) => prepared({ kind: 'skip', result: { runTimerId: timerId, fired: false, ...result } });

    const lock = (await sql<{ status: string }>`select status from public.run_timers where workspace_id = ${ws}::uuid and id = ${timerId}::uuid for update`.execute(tx)).rows[0];
    const facts = lock ? await this.#facts(tx, ws, timerId) : null;
    if (!facts) return skip({ skipped: 'gone' });
    if (facts.runId !== runId) throw permanent("The timer job names a run other than its timer's.");
    // a fire of this job that already committed wrote `jobs.result` and its move cancelled this timer: not "left the state"
    const done = (await sql<{ result: unknown }>`select result from public.jobs where workspace_id = ${ws}::uuid and id = ${job.id}::uuid`.execute(tx)).rows[0]?.result ?? null;
    const replay = done !== null && facts.action === 'fire_transition';
    if (!replay) {
      if (facts.status !== 'pending' && facts.status !== 'enqueued') return skip({ skipped: facts.status });
      if (facts.runStatus !== 'running' || facts.runStateId !== facts.stateId) {
        await this.#settle(tx, ws, timerId, 'cancelled');
        return skip({ skipped: 'left_state' });
      }
    }
    if (facts.action === 'fire_transition') {
      if (facts.transitionKey === null || facts.transitionKey === '') return this.#skipGiveUp(tx, ws, timerId, `invalid_config: timer "${facts.key}" fires no transition`, skip);
      return prepared({
        kind: 'fire', runTimerId: timerId, runId, stateId: facts.stateId, key: facts.key, transitionKey: facts.transitionKey, lockVersion: facts.lockVersion,
        finalAttempt: job.attempts + 1 >= job.maxAttempts, workspaceId: ws, job: { id: job.id, idempotencyKey: job.idempotencyKey },
      });
    }
    if (facts.action !== 'notify' && facts.action !== 'escalate') return this.#skipGiveUp(tx, ws, timerId, `invalid_config: timer "${facts.key}" has an unknown action "${facts.action}"`, skip);
    return prepared({ kind: 'notice', runTimerId: timerId, runId, stateId: facts.stateId });
  }

  /** NO transaction open (a notice has no external call: its writes are `finish`'s). */
  async perform(prepared: TimerPrepared, pctx: PerformContext): Promise<TimerPerformed> {
    const r = prepared.request;
    if (r.kind === 'skip' || r.kind === 'notice') return r;
    const ctx: TenantContext = { workspaceId: r.workspaceId, requestId: pctx.requestId, actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
    try {
      await this.pipeline.fire(ctx, r.runId, r.transitionKey, { input: {}, confirmWarnings: true }, {
        trigger: 'timer',
        grantedKey: r.transitionKey,
        expectedLockVersion: r.lockVersion,
        finalAttempt: r.finalAttempt,
        job: r.job,
      });
      return { kind: 'fired', runTimerId: r.runTimerId };
    } catch (err) {
      // the run moved on (or ended) between prepare and the fire: `finish` decides between finished and retry
      if (err instanceof PlatformError && (err.code === 'conflict' || err.code === 'run_not_running')) {
        return { kind: 'refused', runTimerId: r.runTimerId, runId: r.runId, stateId: r.stateId, key: r.key, lockVersion: r.lockVersion, code: err.code, message: err.message };
      }
      const failure = failureOf(err);
      // a permanent failure would die in the ledger and leave the timer `enqueued` for good: finish gives the timer up instead
      if (failure instanceof JobFailure && failure.permanent) return { kind: 'permanent', runTimerId: r.runTimerId, message: failure.message };
      throw failure;
    }
  }

  async finish(tx: Transaction<DB>, job: JobRow, performed: unknown, _ctx: EngineJobContext): Promise<Record<string, unknown>> {
    if (isReconcile(performed)) {
      // a changed request: the runner forces the job dead and skips `onDead`, so the timer is settled here
      await this.#settleJob(tx, job);
      return { reconciled: true };
    }
    const x = performed as TimerPerformed;
    if (x.kind === 'skip') return x.result;
    const ws = job.workspaceId;
    try {
      // locked again: the pipeline's move (cancelling this row) is over, a later user move waits for this short transaction
      await sql`select 1 from public.run_timers where workspace_id = ${ws}::uuid and id = ${x.runTimerId}::uuid for update`.execute(tx);
      if (x.kind === 'fired') {
        // the fire's own move cancelled this timer with the rest of the run's; it did fire
        await this.#settle(tx, ws, x.runTimerId, 'fired');
        return { runTimerId: x.runTimerId, fired: true };
      }
      if (x.kind === 'permanent') return this.#giveUp(tx, ws, x.runTimerId, x.message);
      if (x.kind === 'refused') {
        // a run that only changed (same state, new lock_version) still owes the escalation: try again; one that left is done
        const now = await this.#facts(tx, ws, x.runTimerId);
        // the run did not move and did not change either: the configuration is at fault (a key that does not leave this state)
        if (now && now.runStatus === 'running' && now.runStateId === x.stateId && now.lockVersion === x.lockVersion) return this.#giveUp(tx, ws, x.runTimerId, `${x.code}: ${x.message}`);
        if (now && now.runStatus === 'running' && now.runStateId === x.stateId) throw new JobFailure(`${x.code}: the run changed while timer "${x.key}" fired`);
        await this.#settle(tx, ws, x.runTimerId, 'cancelled');
        return { runTimerId: x.runTimerId, fired: false, skipped: x.code };
      }
      return await this.#notice(tx, ws, x);
    } catch (err) {
      throw failureOf(err);
    }
  }

  /** The job died (attempts used up, a permanent failure): the timer can never fire, so it is `cancelled`, not left `enqueued`. */
  async onDead(tx: Transaction<DB>, job: JobRow, _error: string, _ctx: EngineJobContext): Promise<void> {
    await this.#settleJob(tx, job);
  }

  async #settleJob(tx: Transaction<DB>, job: JobRow): Promise<void> {
    const id = job.payload.runTimerId;
    if (typeof id === 'string' && isUuid(id)) await this.#settle(tx, job.workspaceId, id, 'cancelled');
  }

  /** A notice writes in this transaction; the row is locked and re-checked: a move that committed since `prepare` has cancelled it. */
  async #notice(tx: Transaction<DB>, ws: string, x: Extract<TimerPerformed, { kind: 'notice' }>): Promise<Record<string, unknown>> {
    const facts = await this.#facts(tx, ws, x.runTimerId);
    if (!facts || (facts.status !== 'pending' && facts.status !== 'enqueued') || facts.runStatus !== 'running' || facts.runStateId !== x.stateId) {
      await this.#settle(tx, ws, x.runTimerId, 'cancelled');
      return { runTimerId: x.runTimerId, fired: false, skipped: 'left_state' };
    }
    const userIds = await this.#recipients(tx, ws, facts.roles);
    const escalation = facts.action === 'escalate';
    const title = escalation ? `Escalation: "${facts.stateName}" is overdue` : `Reminder: "${facts.stateName}" is waiting`;
    const body = `A run of ${facts.workflowName} has been in "${facts.stateName}" longer than allowed (timer ${facts.key}).`;
    let notified = userIds.length;
    // an explicit switch: a channel this build does not know (a future sms) must not silently degrade to in-app
    if (facts.channel !== 'in_app' && facts.channel !== 'email') return this.#giveUp(tx, ws, x.runTimerId, `invalid_config: timer "${facts.key}" has an unknown channel "${facts.channel}"`);
    if (userIds.length > 0 && facts.channel === 'email') {
      // one email per recipient (verified address, role preferences apply); the key is per run timer, which fires once, so a retry queues nothing twice
      notified = ((await sendEmails(tx, this.delivery, ws, x.runTimerId, userIds, title, body)).notified as number);
    } else if (userIds.length > 0) {
      await this.notifications.create(tx, ws, { userIds, kind: escalation ? 'escalation' : 'notify', title, body, link: opsRunLink(ws, x.runId), runId: x.runId });
    }
    await sql`
      insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, actor_kind, actor_id, note)
      values (${ws}::uuid, ${x.runId}::uuid, 'timer', ${facts.stateId}::uuid, ${facts.stateId}::uuid, 'system', null,
              ${`timer ${facts.key}: ${facts.action}${userIds.length === 0 ? ' (nobody to notify)' : ''}`})`.execute(tx);
    await this.#settle(tx, ws, x.runTimerId, 'fired');
    return { runTimerId: x.runTimerId, fired: true, notified };
  }

  /** `prepare`'s give-up: the timer is settled in its own (committed) transaction and `perform` has nothing to do. */
  async #skipGiveUp(tx: Transaction<DB>, ws: string, runTimerId: string, reason: string, skip: (r: Record<string, unknown>) => TimerPrepared): Promise<TimerPrepared> {
    await this.#settle(tx, ws, runTimerId, 'cancelled');
    return skip({ skipped: 'permanent', reason: reason.slice(0, 500) });
  }

  /** A timer that can never fire is `cancelled` and its job finishes (throwing would roll the status back and leave it `enqueued`). */
  async #giveUp(tx: Transaction<DB>, ws: string, runTimerId: string, reason: string): Promise<Record<string, unknown>> {
    await this.#settle(tx, ws, runTimerId, 'cancelled');
    return { runTimerId, fired: false, skipped: 'permanent', reason: reason.slice(0, 500) };
  }

  async #facts(tx: Transaction<DB>, ws: string, runTimerId: string): Promise<TimerFacts | null> {
    const r = await sql<{
      run_id: string; status: string; action: string; key: string; transition_key: string | null; roles: string[]; channel: string; state_id: string; state_name: string;
      workflow_name: string; run_status: string; run_state_id: string | null; lock_version: number;
    }>`
      select rt.run_id, rt.status, st.action, st.key, st.transition_key, st.roles, st.channel, st.state_id, s.name as state_name, w.name as workflow_name,
             r.status as run_status, r.current_state_id as run_state_id, r.lock_version
      from public.run_timers rt
      join public.state_timers st on st.workspace_id = rt.workspace_id and st.id = rt.timer_id
      join public.states s on s.workspace_id = st.workspace_id and s.id = st.state_id
      join public.workflow_runs r on r.workspace_id = rt.workspace_id and r.id = rt.run_id
      join public.workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id
      where rt.workspace_id = ${ws}::uuid and rt.id = ${runTimerId}::uuid`.execute(tx);
    const x = r.rows[0];
    return x
      ? { runId: x.run_id, status: x.status, action: x.action, key: x.key, transitionKey: x.transition_key, roles: x.roles, channel: x.channel, stateId: x.state_id, stateName: x.state_name, workflowName: x.workflow_name, runStatus: x.run_status, runStateId: x.run_state_id, lockVersion: x.lock_version }
      : null;
  }

  /** Ends a live timer as `fired` or `cancelled` (a timer already `fired` stays; the fire's move may have cancelled it first). */
  async #settle(tx: Transaction<DB>, ws: string, runTimerId: string, status: 'fired' | 'cancelled'): Promise<void> {
    await sql`
      update public.run_timers set status = ${status}
      where workspace_id = ${ws}::uuid and id = ${runTimerId}::uuid and status <> 'fired' and (${status}::text = 'fired' or status in ('pending', 'enqueued'))`.execute(tx);
  }

  /** Active members whose base role or one of whose custom roles is in `roles`, in a stable order. */
  async #recipients(tx: Transaction<DB>, ws: string, roles: string[]): Promise<string[]> {
    if (roles.length === 0) return [];
    const r = await sql<{ user_id: string }>`
      select m.user_id from public.workspace_members m
      where m.workspace_id = ${ws}::uuid and m.status = 'active' and (m.role = any(${roles}::text[]) or m.role_keys && ${roles}::text[])
      order by m.user_id`.execute(tx);
    return r.rows.map((x) => x.user_id);
  }
}
