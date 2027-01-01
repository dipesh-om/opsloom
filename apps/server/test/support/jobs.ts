import { DelayedError } from 'bullmq';
import type { INestApplication } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { BullmqRunner, DeadLetteredError, DeliveryUnresolvedError } from '../../src/modules/jobs/bullmq-runner';
import type { QueueName } from '../../src/modules/jobs/queues';
import type { TestApp } from './app';
import { adminSql } from './db';

// 02-interfaces.md §10 (X4): the one drain helper for every track's tests (replaces D's drainEngineJobs and P's
// drainQueue('wb_events')). Runs against the latest `createTestApp` of the test file.

let current: INestApplication | null = null;

/** Called by `createTestApp` (and with null on close). */
export function bindJobsApp(app: INestApplication | null): void {
  current = app;
}

export interface DrainOptions {
  /** Upper bound on drain rounds (default 50), so a message that keeps failing cannot loop forever. */
  maxRounds?: number;
  /** Claim messages whether or not they are due (e.g. a retry scheduled seconds ahead, a delayed timer). */
  ignoreDelay?: boolean;
}

/** `ignoreDelay` claims rows due up to this far ahead (seconds): effectively "whenever". */
const IGNORE_DELAY_HORIZON_SECONDS = 10 * 365 * 24 * 3600;
const DRAIN_BATCH = 500;

interface DispatchedRow {
  workspace_id: string;
  id: string;
  generation: number;
  message: unknown;
}

/**
 * The outbox relay's claim + `dispatched` mark (same SQL, one `withQueue` transaction, `OutboxRelay.#relayQueue`) without the
 * Redis hop: a Worker loop would race the test, and Redis would keep the jobs of every spec in the shared queue. The rows are
 * then delivered in-process through the code path the BullMQ Worker runs (`BullmqRunner.process`: fence, `JobsRunner.deliver`, outcome).
 */
async function dispatchDue(app: INestApplication, queue: QueueName, horizonSeconds: number): Promise<DispatchedRow[]> {
  return app.get(DbService).withQueue(`test-drain:${queue}`, async (tx) => {
    const r = await sql<DispatchedRow>`
      select workspace_id::text workspace_id, id::text id, generation, message
      from private.queue_outbox_claim(${queue}::text, ${horizonSeconds}::double precision, ${DRAIN_BATCH}::int)`.execute(tx);
    if (r.rows.length === 0) return [];
    await sql`
      select private.queue_outbox_mark_dispatched(${r.rows.map((x) => x.workspace_id)}::uuid[], ${r.rows.map((x) => x.id)}::uuid[],
                                                  ${r.rows.map((x) => x.generation)}::int[])`.execute(tx);
    return r.rows;
  });
}

/**
 * Drains `queue` the way production does, in-process: per round, the due `pending` outbox rows are dispatched and each is delivered
 * through `BullmqRunner.process` (concurrently within a round, as a Worker would). A retry or pause writes a new generation and is
 * picked up by the next round; a round that processes nothing (or `maxRounds`) ends it. Returns the total delivered. A dead-lettered
 * or unresolved delivery counts as processed (the ledger / `dead_letters` hold the outcome); anything else propagates.
 */
export async function drainQueue(queue: QueueName, opts: DrainOptions = {}): Promise<number> {
  if (!current) throw new Error('no test app: call createTestApp() in beforeAll first');
  const app = current;
  const runner = app.get(BullmqRunner);
  const maxRounds = opts.maxRounds ?? 50;
  const horizon = opts.ignoreDelay ? IGNORE_DELAY_HORIZON_SECONDS : 0;
  let total = 0;
  for (let round = 0; round < maxRounds; round++) {
    const rows = await dispatchDue(app, queue, horizon);
    if (rows.length === 0) break;
    // A job the per-workspace limit refuses is moved to the delayed set by BullMQ (`moveToDelayed` + `DelayedError`, no attempt
    // spent); here it is offered again once the round's other deliveries have finished.
    // Each pass admits at most the workspace's limit, so a round of N jobs needs about N / limit passes: only a stall (a pass that
    // delivers nothing, 100 in a row) is an error, never the size of the round.
    let todo = rows;
    for (let stalled = 0; todo.length > 0; ) {
      if (stalled > 100) throw new Error('drainQueue: deliveries stayed over the per-workspace concurrency limit');
      const results = await Promise.allSettled(
        todo.map((r) =>
          runner.process(queue, {
            data: { workspaceId: r.workspace_id, id: r.id, generation: r.generation, queue, message: r.message },
            stalledCounter: 0,
            moveToDelayed: () => Promise.resolve(),
          }),
        ),
      );
      const delayed: DispatchedRow[] = [];
      results.forEach((res, i) => {
        if (res.status !== 'rejected') return;
        if (res.reason instanceof DelayedError) delayed.push(todo[i]);
        else if (!(res.reason instanceof DeadLetteredError) && !(res.reason instanceof DeliveryUnresolvedError)) throw res.reason;
      });
      stalled = delayed.length === todo.length ? stalled + 1 : 0;
      todo = delayed;
    }
    total += rows.length;
  }
  return total;
}

// ---------------------------------------------------------------------------------------------------------------------
// Track A helpers on top of N's `drainQueue` (the real `JobsRunner`).

interface JobRow {
  workspace_id: string;
  kind: string;
  id: string;
  idempotency_key: string;
  depth: number;
  root_run_id: string | null;
  payload: unknown;
}

const toMessage = (r: JobRow): QueueMessage => ({
  workspaceId: r.workspace_id,
  kind: r.kind,
  jobId: r.id,
  idempotencyKey: r.idempotency_key,
  depth: r.depth,
  rootRunId: r.root_run_id,
  payload: r.payload,
});

/**
 * Every message enqueued on `queue`, oldest first, whatever its state: the ledger rows (`public.jobs`, every status —
 * A's `wb_maintenance` kinds have one) plus the live outbox messages (`wb_events` messages have no
 * ledger row and stay there, since no test app starts the workers unless asked). `rowId`, when given, keeps the
 * messages whose `payload.rowId` matches (`rows.upserted` carries `rowIds`, not filterable this way).
 */
export async function readQueue(queue: QueueName, rowId?: string): Promise<QueueMessage[]> {
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(queue)) throw new Error(`bad queue name ${queue}`);
  const filter = rowId !== undefined ? `and payload ->> 'rowId' = $2` : '';
  const args = rowId !== undefined ? [queue, rowId] : [queue];
  const ledger = await adminSql<JobRow & { at: string }>(
    `select workspace_id, kind, id, idempotency_key, depth, root_run_id, payload, created_at::text at from public.jobs
     where queue = $1 ${filter}`,
    args,
  );
  const outboxFilter = rowId !== undefined ? `and message #>> '{payload,rowId}' = $2` : '';
  const queued = await adminSql<{ message: QueueMessage; at: string }>(
    `select message, created_at::text at from public.queue_outbox where queue = $1 and state in ('pending', 'dispatched') ${outboxFilter}`,
    rowId !== undefined ? [queue, rowId] : [queue],
  );
  const seen = new Set(ledger.map((r) => r.id));
  const rows = [
    ...ledger.map((r) => ({ at: r.at, msg: toMessage(r) })),
    ...queued.filter((q) => !seen.has(q.message.jobId)).map((q) => ({ at: q.at, msg: q.message })),
  ];
  return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((r) => r.msg);
}

export interface MaintenanceDrainOptions {
  /** 1 = ONE round: each message pending at the start gets one delivery, and a retry (recorded failure, `FinishRetry`, pause) is left for the next call. Default: rounds until nothing is left. */
  maxDeliveries?: number;
  /** A handler error is recorded on the ledger (`attempts`, `last_error`, status `failed`) and does not fail the call. Default: the call throws when a job failed or died during it. */
  tolerateErrors?: boolean;
  /** Ledger `max_attempts` of the pending jobs: a job dies (its `onDead` runs) after this many failed attempts. */
  deadAfter?: number;
}

/**
 * Drains `wb_maintenance` on N's real runner (claim → prepare/perform/finish or handle → ack/retry/dead-letter),
 * draining via `drainQueue` until a round processes nothing (one round with `maxDeliveries: 1`). Retry delays are ignored
 * (`ignoreDelay`, the tests do not wait). Loud by default, as A's earlier drain was: a job that failed or went dead during the call
 * (status `failed`/`dead`, other than a `FinishRetry` wait) throws with its `last_error`, unless `tolerateErrors`. Returns the messages processed.
 */
export async function runMaintenanceJobs(_t: TestApp, opts: MaintenanceDrainOptions = {}): Promise<number> {
  const bad = (): Promise<{ id: string; kind: string; status: string; last_error: string | null }[]> =>
    adminSql(`select id, kind, status, last_error from public.jobs where queue = 'wb_maintenance' and status in ('failed', 'dead') and last_error is distinct from 'finish_retry'`);
  const before = new Set((await bad()).map((r) => r.id));
  if (opts.deadAfter !== undefined) {
    await adminSql(`update public.jobs set max_attempts = $1 where queue = 'wb_maintenance' and status in ('pending', 'failed')`, [opts.deadAfter]);
  }
  const processed = await drainQueue('wb_maintenance', { ignoreDelay: true, maxRounds: opts.maxDeliveries === 1 ? 1 : 60 });
  if (!opts.tolerateErrors) {
    const failed = (await bad()).filter((r) => !before.has(r.id));
    if (failed.length > 0) throw new Error(`maintenance job(s) failed: ${failed.map((f) => `${f.kind} ${f.status}: ${f.last_error}`).join('; ')}`);
  }
  return processed;
}

/** Kept for the earlier suites: drains the queue with the loud (throwing) defaults. */
export async function runPurgeJobs(t: TestApp): Promise<number> {
  return runMaintenanceJobs(t);
}

/**
 * Makes `CalcStep.run` reject for ONE table and behave normally for every other. The maintenance queue is stack-global and a
 * drain runs whatever is pending (another spec's recompute, a concurrent jest process), so a blanket `mockRejectedValue` would
 * fail those jobs too ("calc_recompute dead: …") instead of just the job under test.
 */
export function failCalcStepFor(step: { run: (...a: never[]) => unknown }, tableId: string, err: Error): jest.SpyInstance {
  const original = step.run.bind(step) as (...a: unknown[]) => Promise<unknown>;
  return jest.spyOn(step as never, 'run' as never).mockImplementation(((...args: unknown[]) => {
    const meta = args[1] as { table?: { id?: string } } | undefined;
    if (meta?.table?.id === tableId) return Promise.reject(err);
    return original(...args);
  }) as never) as never;
}
