import { Inject, Injectable } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { beforeCommit } from '../../../db/pre-commit';
import { stampTrace } from '../../../db/trace-binding';
import { linkStep, linkSteps, traceIdOf } from '../../../db/trace-links';
import { JOBS_CONFIG, type JobsConfig } from '../../jobs/jobs.config';
import { JobsService } from '../../jobs/jobs.service';
import { BullmqTransport } from '../../jobs/bullmq-transport';
import { routeKind } from '../../jobs/queues';
import { withRole } from '../../tables/ddl/ddl-executor';

export type EngineJobKind = 'invoke' | 'webhook' | 'notify' | 'create_row' | 'update_row' | 'connector' | 'fire_transition' | 'timer' | 'payments.reconcile' | 'invoker.reschedule';

/**
 * `workspaceId` is required and not in the plan's `JobSpec`: the ledger insert and the message need it and a transaction
 * does not carry it (deviation, Task 6; recorded in 03-interface-resolutions).
 */
export interface JobSpec {
  workspaceId: string;
  kind: EngineJobKind;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  eventId?: string;
  runId?: string;
  rootRunId: string | null;
  depth: number;
  maxAttempts?: number;
  delaySeconds?: number;
}

/** `jobs.max_attempts` a job is queued with when the spec names none. Rev 7 H7: 10 (the column default too). */
const DEFAULT_MAX_ATTEMPTS = 10;

/** The ledger row as handlers see it (`public.jobs`, camelCased). `attempts` counts failures, `attempt` prepares. */
export interface JobRow {
  id: string;
  workspaceId: string;
  kind: string;
  queue: string;
  status: 'pending' | 'done' | 'failed' | 'dead';
  phase: 'pending' | 'in_flight' | 'done' | 'failed' | 'reconcile';
  attempts: number;
  attempt: number;
  maxAttempts: number;
  idempotencyKey: string;
  eventId: string | null;
  runId: string | null;
  rootRunId: string | null;
  depth: number;
  payload: Record<string, unknown>;
}

/** Transactions that already carry the role switch of `#asApp`. */
const ROLE_SWITCHED = new WeakSet<object>();

/**
 * The producer side of the engine's job ledger (Track D Task 6): `public.jobs` row + outbox message in the caller's
 * transaction (transactional outbox). The ledger row is what the runner locks, what `GET /jobs` lists and what
 * `POST /jobs/:id/retry` re-queues; N's `JobsService.enqueue` records the message id on it.
 *
 * `enqueue(tx, msg, opts)` is the same operation for any `QueueMessage` and has `JobsPort`'s exact signature, so
 * A's `JOBS_PORT` can be `useExisting: EngineJobsService` (replacing `LedgeredJobs`). `queue(tx, spec)` is the engine's
 * typed front door over it.
 */
@Injectable()
export class EngineJobsService {
  constructor(
    private readonly jobs: JobsService,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
    private readonly transport: BullmqTransport,
  ) {}

  /** Inserts the ledger row (`on conflict (workspace_id, idempotency_key) do nothing`) and enqueues its message. */
  async queue(tx: Transaction<DB>, spec: JobSpec): Promise<{ jobId: string; created: boolean }> {
    const msg: QueueMessage = {
      workspaceId: spec.workspaceId,
      kind: spec.kind,
      jobId: '',
      idempotencyKey: spec.idempotencyKey,
      depth: spec.depth,
      rootRunId: spec.rootRunId,
      payload: spec.payload,
    };
    await this.#ensureFlagInsertRole(tx);
    return withRole(tx, 'wb_app', () =>
      this.#ledgered(tx, msg, {
        delaySeconds: spec.delaySeconds,
        maxAttempts: spec.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        eventId: spec.eventId ?? null,
        runId: spec.runId ?? null,
      }),
    );
  }

  /**
   * (Task 15b, Rev 7 H8) `queue` for a whole fan-out: ONE multi-row `insert ... on conflict do nothing returning` of the ledger
   * rows and ONE `BullmqTransport.sendBatch` per (queue, delay) for the rows this call created, so a redelivered producer queues nothing
   * twice. All specs must name one workspace. Returns how many ledger rows were created.
   */
  async queueMany(tx: Transaction<DB>, specs: JobSpec[]): Promise<{ created: number }> {
    if (specs.length === 0) return { created: 0 };
    const ws = specs[0].workspaceId;
    if (specs.some((s) => s.workspaceId !== ws)) throw new PlatformError('internal', 'queueMany: the specs name more than one workspace');
    const rows = specs.map((s) => ({
      kind: s.kind,
      queue: routeKind(this.config.routes, s.kind),
      key: s.idempotencyKey,
      depth: s.depth,
      root: s.rootRunId,
      payload: s.payload ?? {},
      event: s.eventId ?? null,
      run: s.runId ?? null,
      max: s.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      delay: s.delaySeconds ?? 0,
    }));
    await this.#ensureFlagInsertRole(tx);
    return withRole(tx, 'wb_app', async () => {
      const member = (await sql<{ ok: boolean }>`select private.is_member(${ws}::uuid) ok`.execute(tx)).rows[0];
      if (!member?.ok) throw new PlatformError('forbidden', 'Cannot enqueue for another workspace');
      const inserted = (
        await sql<{ id: string; idempotency_key: string }>`
          insert into public.jobs (workspace_id, id, kind, queue, status, idempotency_key, depth, root_run_id, payload, event_id, run_id, max_attempts, run_after, trace_id)
          select ${ws}::uuid, private.uuid_v7(), s.kind, s.queue, 'pending', s.key, s.depth, s.root, s.payload, s.event, s.run, s.max,
                 now() + make_interval(secs => s.delay), ${traceIdOf(tx)}::uuid
          from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
               as s(kind text, queue text, key text, depth int, root uuid, payload jsonb, event uuid, run uuid, max int, delay double precision)
          on conflict (workspace_id, idempotency_key) do nothing
          returning id, idempotency_key`.execute(tx)
      ).rows;
      if (inserted.length === 0) return { created: 0 };
      await linkSteps(tx, ws, inserted.map((j) => ({ kind: 'job' as const, id: j.id })), 'job');
      const byKey = new Map(rows.map((r, i) => [r.key, { row: r, spec: specs[i] }]));
      // group the created rows by (queue, delay): one send_batch each
      const groups = new Map<string, { queue: string; delay: number; jobs: { id: string; message: QueueMessage }[] }>();
      for (const j of inserted) {
        const hit = byKey.get(j.idempotency_key);
        if (!hit) throw new PlatformError('internal', 'queueMany: a created ledger row matches no spec');
        const g = `${hit.row.queue}\u0000${hit.row.delay}`;
        const group = groups.get(g) ?? { queue: hit.row.queue, delay: Math.ceil(hit.row.delay), jobs: [] };
        groups.set(g, group);
        group.jobs.push({
          id: j.id,
          message: stampTrace<QueueMessage>(tx, { workspaceId: ws, kind: hit.spec.kind, jobId: j.id, idempotencyKey: hit.spec.idempotencyKey, depth: hit.spec.depth, rootRunId: hit.spec.rootRunId, payload: hit.spec.payload ?? {} }),
        });
      }
      for (const g of groups.values()) {
        const sent = await this.transport.sendBatch(tx, g.queue, g.jobs.map((j) => j.message), g.delay);
        if (sent.length !== g.jobs.length) throw new PlatformError('internal', 'queueMany: sendBatch returned an unexpected number of messages');
      }
      return { created: inserted.length };
    });
  }

  /**
   * A ledger row that is `dead` from the start, with no queue message: the job the producer already knows can never run
   * (Task 8: an `event` payload that fails its event type's schema; `last_error` says why). Same idempotency contract as
   * `queue`; `POST /jobs/:id/retry` re-queues it like any dead job (it has no `msg_id`).
   */
  async queueDead(tx: Transaction<DB>, spec: JobSpec, dead: { reason: string; lastError: string }): Promise<{ jobId: string; created: boolean }> {
    const queue = routeKind(this.config.routes, spec.kind);
    return withRole(tx, 'wb_app', async () => {
      const inserted = (
        await sql<{ id: string }>`
          insert into public.jobs (workspace_id, id, kind, queue, status, dead_reason, last_error, phase, idempotency_key, depth, root_run_id, payload,
                                   event_id, run_id, max_attempts, trace_id)
          values (${spec.workspaceId}::uuid, private.uuid_v7(), ${spec.kind}, ${queue}, 'dead', ${dead.reason}, ${dead.lastError}, 'failed',
                  ${spec.idempotencyKey}, ${spec.depth}, ${spec.rootRunId}::uuid, ${JSON.stringify(spec.payload ?? {})}::jsonb,
                  ${spec.eventId ?? null}::uuid, ${spec.runId ?? null}::uuid, ${spec.maxAttempts ?? DEFAULT_MAX_ATTEMPTS}::int, ${traceIdOf(tx)}::uuid)
          on conflict (workspace_id, idempotency_key) do nothing
          returning id`.execute(tx)
      ).rows[0];
      if (inserted) {
        await linkStep(tx, spec.workspaceId, { kind: 'job', id: inserted.id }, 'job');
        return { jobId: inserted.id, created: true };
      }
      const existing = (
        await sql<{ id: string }>`
          select id from public.jobs where workspace_id = ${spec.workspaceId}::uuid and idempotency_key = ${spec.idempotencyKey}`.execute(tx)
      ).rows[0];
      if (!existing) throw new PlatformError('internal', 'job ledger conflict without a row');
      return { jobId: existing.id, created: false };
    });
  }

  /**
   * `JobsPort.enqueue`: a message for a ledgered queue (`wb_jobs`, `wb_maintenance`) gets its ledger row
   * first (`msg.jobId` is the row id when it is a uuid), a repeat idempotency key enqueues nothing and returns the
   * existing message id; `wb_events` and `inflow_jobs` messages carry no ledger row and are sent as is. Returns the outbox message id.
   * Runs as `wb_app` even inside a `withDdl` (`wb_ddl`) transaction (the ledger and `queue_ready` grants are `wb_app`'s).
   */
  async enqueue(tx: Transaction<DB>, msg: QueueMessage, opts: { delaySeconds?: number; maxAttempts?: number } = {}): Promise<string> {
    const queue = routeKind(this.config.routes, msg.kind);
    await this.#ensureFlagInsertRole(tx);
    return withRole(tx, 'wb_app', async () => {
      if (queue !== 'wb_jobs' && queue !== 'wb_maintenance') return this.jobs.enqueue(tx, msg, opts);
      const { jobId } = await this.#ledgered(tx, msg, opts);
      const row = (await sql<{ msg_id: string | null }>`
        select msg_id::text from public.jobs where workspace_id = ${msg.workspaceId}::uuid and id = ${jobId}::uuid`.execute(tx)).rows[0];
      return row?.msg_id ?? jobId;
    });
  }

  async #ledgered(
    tx: Transaction<DB>,
    msg: QueueMessage,
    opts: { delaySeconds?: number; maxAttempts?: number; eventId?: string | null; runId?: string | null },
  ): Promise<{ jobId: string; created: boolean }> {
    const queue = routeKind(this.config.routes, msg.kind);
    const delay = opts.delaySeconds ?? 0;
    const givenId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(msg.jobId) ? msg.jobId : null;
    const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const inserted = (
      await sql<{ id: string }>`
        insert into public.jobs (workspace_id, id, kind, queue, status, idempotency_key, depth, root_run_id, payload,
                                 event_id, run_id, max_attempts, run_after, trace_id)
        values (${msg.workspaceId}::uuid, coalesce(${givenId}::uuid, private.uuid_v7()), ${msg.kind}, ${queue}, 'pending',
                ${msg.idempotencyKey}, ${msg.depth}, ${msg.rootRunId}::uuid, ${JSON.stringify(msg.payload ?? {})}::jsonb,
                ${opts.eventId ?? null}::uuid, ${opts.runId ?? null}::uuid,
                ${maxAttempts}::int,
                now() + make_interval(secs => ${delay}::double precision), ${traceIdOf(tx)}::uuid)
        on conflict (workspace_id, idempotency_key) do nothing
        returning id`.execute(tx)
    ).rows[0];
    if (inserted) await linkStep(tx, msg.workspaceId, { kind: 'job', id: inserted.id }, 'job');
    if (!inserted) {
      const existing = (
        await sql<{ id: string }>`
          select id from public.jobs where workspace_id = ${msg.workspaceId}::uuid and idempotency_key = ${msg.idempotencyKey}`.execute(tx)
      ).rows[0];
      if (!existing) throw new PlatformError('internal', 'job ledger conflict without a row');
      return { jobId: existing.id, created: false };
    }
    await this.jobs.enqueue(tx, { ...msg, jobId: inserted.id }, { delaySeconds: delay });
    return { jobId: inserted.id, created: true };
  }

  /** The ledger row. Called with the row already locked by the runner (`for update`), so it is read as is. */
  async load(tx: Transaction<DB>, workspaceId: string, jobId: string): Promise<JobRow | null> {
    const r = await sql<JobRow>`
      select id, workspace_id as "workspaceId", kind, queue, status, phase, attempts, attempt, max_attempts as "maxAttempts",
             idempotency_key as "idempotencyKey", event_id as "eventId", run_id as "runId", root_run_id as "rootRunId",
             depth, payload
      from public.jobs where workspace_id = ${workspaceId}::uuid and id = ${jobId}::uuid`.execute(tx);
    return r.rows[0] ?? null;
  }

  /**
   * N's `queue_ready` flag insert is a `last` pre-commit hook and runs as the transaction's role at commit time: in a
   * `withDdl` transaction (`wb_ddl`, no grant on `queue_ready`) an earlier `last` hook switches the rest of the
   * transaction to `wb_app` (transaction-local). Registered once per transaction, before the first enqueue.
   */
  async #ensureFlagInsertRole(tx: Transaction<DB>): Promise<void> {
    if (ROLE_SWITCHED.has(tx)) return;
    const { cu } = (await sql<{ cu: string }>`select current_user::text cu`.execute(tx)).rows[0];
    if (cu === 'wb_app') return;
    ROLE_SWITCHED.add(tx);
    beforeCommit(tx, async () => void (await sql`select set_config('role', 'wb_app', true)`.execute(tx)), { last: true });
  }
}
