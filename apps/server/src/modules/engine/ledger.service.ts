import { Inject, Injectable, Optional } from '@nestjs/common';
import { decodeCursor, encodeCursor, type EventDTO, type JobDTO, JobDTOSchema, type LedgerQuery, type Page, type SortSpec } from '@wb/types';
import { type RawBuilder, sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { JOB_NOTIFIER, type JobNotifier } from '../jobs/jobs.runner';
import { JobsService } from '../jobs/jobs.service';
import { BullmqTransport } from '../jobs/bullmq-transport';

const SORT: SortSpec = { column: 'created_at', dir: 'desc' };
const DEFAULT_LIMIT = 50;
/** `created_at` as fixed-width UTC ISO with microseconds: lexicographic order = time order, and exact for the cursor. */
export const ISO = (col: string): RawBuilder<string> => sql<string>`to_char(${sql.ref(col)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ISO_US_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeBefore(before: string): { at: string; id: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !ISO_US_RE.test(c.value) || !UUID_RE.test(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { at: c.value, id: c.id };
}

export const JOB_COLUMNS = sql`
  id, kind, status, dead_reason as "deadReason", phase, attempts, max_attempts as "maxAttempts",
  ${ISO('run_after')} as "runAfter", idempotency_key as "idempotencyKey", event_id as "eventId", run_id as "runId",
  depth, last_error as "lastError", result, ${ISO('created_at')} as "createdAt", ${ISO('updated_at')} as "updatedAt"`;

function runFilter(run: string): string {
  if (!UUID_RE.test(run)) throw new PlatformError('bad_request', 'run must be a uuid');
  return run.toLowerCase();
}

const DEAD_REASONS: ReadonlySet<string> = new Set(JobDTOSchema.shape.deadReason.unwrap().options);

/** `jobs.dead_reason` is free text in SQL (0003); a value the contract does not list reads as the generic `dead_job`. */
export function knownDeadReason(j: JobDTO): JobDTO {
  return j.deadReason === null || DEAD_REASONS.has(j.deadReason) ? j : { ...j, deadReason: 'dead_job' };
}

/** The event and job ledgers (Track D Task 6): keyset pages, newest first; the route checks `monitor_runs`. */
@Injectable()
export class LedgerService {
  constructor(
    private readonly db: DbService,
    private readonly jobs: JobsService,
    private readonly transport: BullmqTransport,
    @Optional() @Inject(JOB_NOTIFIER) private readonly notifier?: JobNotifier,
  ) {}

  /** `kind` = event type, `run` = the run that raised it (`run_id`). */
  async events(ctx: TenantContext, q: LedgerQuery): Promise<Page<EventDTO>> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const where = [sql`workspace_id = ${ctx.workspaceId}::uuid`];
    if (q.kind !== undefined) where.push(sql`type = ${q.kind}`);
    if (q.run !== undefined) where.push(sql`run_id = ${runFilter(q.run)}::uuid`);
    const rows = await this.#page<EventDTO>(ctx, 'public.events', sql`
      id, source, type, emitter_id as "emitterId", run_id as "runId", root_run_id as "rootRunId", depth,
      table_id as "tableId", row_id as "rowId", payload, ${ISO('created_at')} as "createdAt"`, where, q.before, limit);
    return this.#toPage(rows, limit);
  }

  async jobsPage(ctx: TenantContext, q: LedgerQuery): Promise<Page<JobDTO>> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const where = [sql`workspace_id = ${ctx.workspaceId}::uuid`];
    if (q.status !== undefined) where.push(sql`status = ${q.status}`);
    if (q.kind !== undefined) where.push(sql`kind = ${q.kind}`);
    if (q.run !== undefined) where.push(sql`run_id = ${runFilter(q.run)}::uuid`);
    const rows = await this.#page<JobDTO>(ctx, 'public.jobs', JOB_COLUMNS, where, q.before, limit);
    return this.#toPage(rows.map(knownDeadReason), limit);
  }

  /**
   * `failed` | `dead` → `pending`, `attempts` 0, `phase` pending, a fresh message now (the old one, still waiting out its
   * delay for a `failed` job, is cancelled by its outbox row); anything else → 409 `job_not_retryable`, and so is a `failed` job whose phase
   * is `in_flight`/`reconcile` (a perform may still be running or unresolved; 6b's reconcile owns those).
   *
   * Lock order is N's (`#preparePhase`, the failure path): the outbox message row first, then the `jobs` row. The job's
   * live outbox rows are read unlocked, locked, then the `jobs` row locked and the rows re-read (a worker claim or failure
   * between the two changes nothing we hold, but a concurrent retry could: then we start over). Taking `jobs` first
   * would deadlock against a worker that holds the message row and waits for the `jobs` row.
   */
  async retry(ctx: TenantContext, jobId: string): Promise<JobDTO> {
    const dto = await this.db.withTenant(ctx, (tx) => this.retryInTx(tx, ctx.workspaceId, jobId));
    await this.notifyRetried(ctx.workspaceId, jobId);
    return dto;
  }

  /**
   * The body of `retry` inside the caller's transaction, which must be a member of `ws` (a tenant transaction, or a platform
   * worker transaction for `ws`: the console's bulk retry and DLQ replay). Same errors as `retry`. Call `notifyRetried` after
   * the transaction commits.
   */
  async retryInTx(tx: Transaction<DB>, ws: string, jobId: string): Promise<JobDTO> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const live = () => this.#liveMessages(tx, ws, jobId);
      const peek = await live();
      for (const m of peek) await this.transport.lockMessage(tx, { queue: m.queue, msgId: m.id, workspaceId: ws });
      const job = (
        await sql<{ id: string; kind: string; queue: string; status: string; phase: string; idempotency_key: string; depth: number; root_run_id: string | null; payload: unknown; trace_id: string | null; payload_expired_at: string | null }>`
          select id, kind, queue, status, phase, idempotency_key, depth, root_run_id, payload, trace_id, payload_expired_at::text from public.jobs
          where workspace_id = ${ws}::uuid and id = ${jobId}::uuid for update`.execute(tx)
      ).rows[0];
      if (!job) throw new PlatformError('not_found', 'Job not found');
      const now = await live();
      if (now.length !== peek.length || now.some((m, i) => m.id !== peek[i].id)) continue; // moved on between the peek and the lock: redo with the current messages
      if (job.status !== 'failed' && job.status !== 'dead') throw new PlatformError('job_not_retryable', `A ${job.status} job cannot be retried`, { status: job.status });
      // a job older than 90 days had its payload scrubbed (tracing retention): there is nothing left to run again
      if (job.payload_expired_at) throw new PlatformError('payload_expired', 'The job payload has expired and can no longer be retried');
      if (job.status === 'failed' && (job.phase === 'in_flight' || job.phase === 'reconcile')) {
        throw new PlatformError('job_not_retryable', `A failed job in phase ${job.phase} cannot be retried`, { status: job.status, phase: job.phase });
      }
      if (job.status === 'failed') for (const m of peek) await this.transport.cancel(tx, { queue: m.queue, msgId: m.id, workspaceId: ws });
      await sql`
        update public.jobs set status = 'pending', phase = 'pending', attempts = 0, dead_reason = null, last_error = null,
          request_hash = null, run_after = now()
        where workspace_id = ${ws}::uuid and id = ${jobId}::uuid`.execute(tx);
      await this.jobs.enqueue(tx, {
        workspaceId: ws,
        kind: job.kind,
        jobId: job.id,
        idempotencyKey: job.idempotency_key,
        depth: job.depth,
        rootRunId: job.root_run_id,
        payload: job.payload,
        // the job keeps its own trace (jobs.trace_id is the source of truth), not the retrying request's; a job with none stays untraced
        ...(job.trace_id ? { traceId: job.trace_id } : {}),
      }, job.trace_id ? {} : { untraced: true });
      return knownDeadReason(await this.#one(tx, ws, jobId));
    }
    throw new PlatformError('conflict', 'Job changed while retrying; try again');
  }

  /** The job's live (pending or dispatched) outbox rows, in id order; `jobs.msg_id` is always null under BullMQ. */
  async #liveMessages(tx: Transaction<DB>, ws: string, jobId: string): Promise<{ id: string; queue: string }[]> {
    return (
      await sql<{ id: string; queue: string }>`
        select id::text, queue from public.queue_outbox
        where workspace_id = ${ws}::uuid and job_id = ${jobId}::uuid and state in ('pending', 'dispatched') order by id`.execute(tx)
    ).rows;
  }

  /** The job-status push after a retry committed. */
  async notifyRetried(ws: string, jobId: string): Promise<void> {
    await this.notifier?.notifyJob(ws, jobId, this.db.lastCommitLsn());
  }

  async #one(tx: Transaction<DB>, ws: string, id: string): Promise<JobDTO> {
    const r = await sql<JobDTO>`select ${JOB_COLUMNS} from public.jobs where workspace_id = ${ws}::uuid and id = ${id}::uuid`.execute(tx);
    return r.rows[0];
  }

  async #page<T extends { id: string; createdAt: string }>(
    ctx: TenantContext,
    table: 'public.events' | 'public.jobs',
    columns: RawBuilder<unknown>,
    where: RawBuilder<unknown>[],
    before: string | undefined,
    limit: number,
  ): Promise<T[]> {
    const cursor = before ? decodeBefore(before) : null;
    if (cursor) where.push(sql`(created_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
    return this.db.withTenant(ctx, async (tx) => {
      const r = await sql<T>`
        select ${columns} from ${sql.table(table)}
        where ${sql.join(where, sql` and `)}
        order by created_at desc, id desc
        limit ${limit + 1}`.execute(tx);
      return r.rows;
    });
  }

  #toPage<T extends { id: string; createdAt: string }>(rows: T[], limit: number): Page<T> {
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor({ value: last.createdAt, id: last.id, sort: SORT }) : null };
  }
}
