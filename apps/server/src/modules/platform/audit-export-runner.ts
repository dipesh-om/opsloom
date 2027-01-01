import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { type PlatformAuditEntryDTO, PlatformAuditEntryDTOSchema } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { Actor } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AUDIT_EXPORT_JOB_LIMITS, AUDIT_EXPORT_MAX_ROWS, auditChunk } from '../workspace/audit-export';
import { PLATFORM_AUDIT_COLUMNS } from './audit-export.service';
import { PlatformAuditExportStorage } from './audit-export-storage';
import { PlatformAuditService } from './platform-audit.service';

export const PLATFORM_EXPORT_COMPLETED_ACTION = 'platform.audit.export_completed';
export const PLATFORM_EXPORT_FAILED_ACTION = 'platform.audit.export_failed';

/** `private.platform_audit_list` returns at most this many rows a call. */
const PAGE = 200;
/** The largest uuid: a cursor at `<instant>|<this>` makes the first page start at the last row of that instant. */
const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
/** Rows rendered into one stored part (a part holds at most 4 MiB). */
const PART_ROWS = 100;
const PART_MAX_BYTES = 4 * 1024 * 1024 - 1;
const ADVISORY_KEY = 'platform_audit_export';

/**
 * How the platform export is driven. Fields, not constants, so a test can switch the background driving off and call the steps itself.
 * Nothing here is state of a job: a job's state is its row alone.
 */
export const PLATFORM_EXPORT_RUNNER = {
  /** start driving a job in this process as soon as it is requested, and sweep on a timer (off under test: a test drives the steps itself) */
  autoStart: process.env.NODE_ENV !== 'test',
  /** an unfinished job nobody touched for this long is handed to the sweep's driver again (a crash, a restart) */
  resumeSeconds: 60,
  /** resumes in a row without progress after which the job is failed (`internal`) */
  maxAttempts: 5,
  sweepIntervalMs: 30_000,
  /** jobs driven at once in this process */
  maxDrivers: 2,
};

interface Job {
  id: string;
  requested_by: string;
  format: 'csv' | 'jsonl';
  range_from: string;
  range_to: string;
  filter_action: string | null;
  filter_actor: string | null;
  filter_workspace: string | null;
  status: 'queued' | 'running';
  cursor: string | null;
  seq: number;
  rows: string;
  bytes: string;
}

export type StepResult = 'more' | 'done' | 'failed' | 'gone' | 'forbidden';

/** The job could not go on; the reason becomes `error_code` (a short code, never request text). */
class JobFailed extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * Drives the platform background export (SP1-05b, platform half). The platform has no workspace, so the job queue (workspace-scoped) is
 * not used: a job is a row, and every step of it commits that row's cursor, counts and stored parts together, so a step either
 * happened completely or not at all. Nothing a crash loses lives in memory: the in-process set below only keeps this process from
 * driving one job twice. A step runs as the requester (their `sub` claim), so `private.platform_audit_list` and the owner rule check
 * on every step that they are still on the platform team; when they are not, the sweep fails the job (`forbidden`).
 *
 * The sweep (a timer, and after a refused step) fails jobs that cannot go on (requester gone, nobody touched them for
 * `staleSeconds`, or too many resumes without progress) and hands every unfinished job nobody touched for `resumeSeconds` back to a
 * driver, counting it as an attempt; a step that commits progress resets the count.
 */
@Injectable()
export class PlatformAuditExportRunner implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #logger = new Logger(PlatformAuditExportRunner.name);
  readonly #driving = new Set<string>();
  #timer: NodeJS.Timeout | null = null;
  #sweeping = false;

  constructor(
    private readonly db: DbService,
    private readonly audit: PlatformAuditService,
    private readonly storage: PlatformAuditExportStorage,
  ) {}

  onApplicationBootstrap(): void {
    if (!PLATFORM_EXPORT_RUNNER.autoStart) return;
    this.#timer = setInterval(() => void this.sweep().catch((e) => this.#logger.warn(`platform audit export sweep failed: ${String(e)}`)), PLATFORM_EXPORT_RUNNER.sweepIntervalMs).unref();
  }

  onModuleDestroy(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Called right after a request commits. Not awaited by the caller. */
  start(jobId: string, userId: string): void {
    if (!PLATFORM_EXPORT_RUNNER.autoStart) return;
    void this.drive(jobId, userId);
  }

  /** Runs steps until the job is finished or a step fails; the sweep takes over after a failure. Never throws. */
  async drive(jobId: string, userId: string): Promise<StepResult | 'skipped' | 'error'> {
    if (this.#driving.has(jobId) || this.#driving.size >= PLATFORM_EXPORT_RUNNER.maxDrivers) return 'skipped';
    this.#driving.add(jobId);
    try {
      for (;;) {
        const r = await this.step(jobId, userId);
        if (r === 'forbidden') void this.sweep().catch(() => undefined);
        if (r !== 'more') return r;
      }
    } catch (e) {
      this.#logger.warn(`platform audit export ${jobId}: step failed, the sweep will resume it: ${String(e)}`);
      return 'error';
    } finally {
      this.#driving.delete(jobId);
    }
  }

  /** One step, in one transaction, as the requester. */
  async step(jobId: string, userId: string): Promise<StepResult> {
    const actor: Actor = { kind: 'user', userId, roles: [], attributes: {} };
    const ctx = { actor, requestId: `platform-audit-export:${jobId}` };
    return this.db.withPlatform(ctx, async (tx) => {
      if (!(await sql<{ ok: boolean }>`select private.platform_rank('platform_viewer') as ok`.execute(tx)).rows[0]?.ok) return 'forbidden';
      // the byte total across staff is read and extended under one lock, taken before the job row (a request takes them in the same order)
      await sql`select pg_advisory_xact_lock(hashtextextended(${ADVISORY_KEY}, 0))`.execute(tx);
      await sql`select private.platform_audit_export_purge_expired()`.execute(tx);
      const job = (
        await sql<Job>`select id, requested_by, format, range_from::text as range_from, range_to::text as range_to, filter_action, filter_actor, filter_workspace,
                              status, cursor, seq, rows::text as rows, bytes::text as bytes
                         from public.platform_audit_export_jobs where id = ${jobId}::uuid and status in ('queued', 'running') for update`.execute(tx)
      ).rows[0];
      if (!job) return 'gone'; // cancelled, finished or not the caller's: nothing to do
      try {
        return await this.#work(tx, ctx, job);
      } catch (e) {
        if (!(e instanceof JobFailed)) throw e;
        await this.#fail(tx, ctx, job, e.code);
        return 'failed';
      }
    });
  }

  /**
   * Fails what cannot go on and gives every unfinished job nobody touched for `resumeSeconds` back to a driver here. Returns the
   * ids it drove. Runs with no claims at all, so the only thing it can reach is `private.platform_audit_export_resumable`.
   */
  async sweep(): Promise<string[]> {
    if (this.#sweeping) return [];
    const room = PLATFORM_EXPORT_RUNNER.maxDrivers - this.#driving.size;
    if (room <= 0) return [];
    this.#sweeping = true;
    try {
      const due = await this.db.withQueue('platform-audit-export-sweep', async (tx) =>
        (
          await sql<{ id: string; requested_by: string }>`select id, requested_by from private.platform_audit_export_resumable(
            ${PLATFORM_EXPORT_RUNNER.resumeSeconds}::int, ${AUDIT_EXPORT_JOB_LIMITS.staleSeconds}::int, ${PLATFORM_EXPORT_RUNNER.maxAttempts}::int, ${room}::int, ${[...this.#driving]}::uuid[])`.execute(tx)
        ).rows,
      );
      await Promise.all(due.map((j) => this.drive(j.id, j.requested_by)));
      return due.map((j) => j.id);
    } finally {
      this.#sweeping = false;
    }
  }

  async #work(tx: Transaction<DB>, ctx: { requestId: string }, job: Job): Promise<StepResult> {
    if (job.status === 'queued') {
      await sql`update public.platform_audit_export_jobs set status = 'running', started_at = now(), updated_at = now() where id = ${job.id}::uuid`.execute(tx);
    }
    const start = `${new Date(job.range_to).toISOString().replace(/Z$/, '999Z')}|${MAX_UUID}`; // the whole last millisecond of the range
    // what the other jobs hold, read once per step; this job's own bytes are counted as they grow
    const others = Number((await sql<{ n: string }>`select private.platform_audit_export_stored_bytes()::text as n`.execute(tx)).rows[0]?.n ?? 0) - Number(job.bytes);
    let cursor = job.cursor;
    let seq = job.seq;
    let rows = Number(job.rows);
    let bytes = Number(job.bytes);
    let more = true;
    for (let page = 0; page < AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage && more; page++) {
      const read = (
        await sql<{ cursor: string; dto: unknown }>`
          select cursor, dto from private.platform_audit_list(${job.filter_action}, ${job.filter_actor}, ${job.filter_workspace}, ${cursor ?? start}, ${PAGE}::int, ${job.range_from}::timestamptz)`.execute(tx)
      ).rows;
      const items: PlatformAuditEntryDTO[] = read.map((x) => PlatformAuditEntryDTOSchema.parse(x.dto));
      // a short page was the last one: the function stops at the start of the range itself
      more = read.length === PAGE;
      if (rows + items.length > AUDIT_EXPORT_MAX_ROWS) throw new JobFailed('too_many_rows');
      // an empty range still gets its CSV header, as the first part
      for (let i = 0; i < Math.max(items.length, 1); i += PART_ROWS) {
        const text = auditChunk(items.slice(i, i + PART_ROWS), job.format, PLATFORM_AUDIT_COLUMNS, seq === 0);
        if (!text) break;
        const size = Buffer.byteLength(text, 'utf8');
        if (size > PART_MAX_BYTES || bytes + size > AUDIT_EXPORT_JOB_LIMITS.maxFileBytes) throw new JobFailed('file_too_large');
        if (others + bytes + size > AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes) throw new JobFailed('quota_exceeded');
        await this.storage.append(tx, job.id, job.requested_by, seq, text);
        seq += 1;
        bytes += size;
      }
      rows += items.length;
      cursor = read[read.length - 1]?.cursor ?? cursor;
    }
    if (more) {
      await sql`update public.platform_audit_export_jobs set cursor = ${cursor}, seq = ${seq}, rows = ${rows}, bytes = ${bytes}, attempts = 0, updated_at = now()
                 where id = ${job.id}::uuid`.execute(tx);
      return 'more';
    }
    await sql`update public.platform_audit_export_jobs
                 set status = 'done', cursor = ${cursor}, seq = ${seq}, rows = ${rows}, bytes = ${bytes}, attempts = 0, updated_at = now(), finished_at = now(),
                     expires_at = now() + make_interval(days => ${AUDIT_EXPORT_JOB_LIMITS.retentionDays})
               where id = ${job.id}::uuid`.execute(tx);
    await this.audit.write(tx, ctx, {
      action: PLATFORM_EXPORT_COMPLETED_ACTION,
      targetType: 'audit_export',
      targetId: job.id,
      // counts and the range, never a filter value
      data: { from: job.range_from, to: job.range_to, format: job.format, filters: [job.filter_action, job.filter_actor, job.filter_workspace].filter((v) => v !== null).length, rows, bytes },
    });
    return 'done';
  }

  async #fail(tx: Transaction<DB>, ctx: { requestId: string }, job: Job, code: string): Promise<void> {
    await this.storage.remove(tx, job.id);
    await sql`update public.platform_audit_export_jobs set status = 'failed', error_code = ${code}, finished_at = now(), updated_at = now(), seq = 0, bytes = 0
               where id = ${job.id}::uuid`.execute(tx);
    await this.audit.write(tx, ctx, { action: PLATFORM_EXPORT_FAILED_ACTION, targetType: 'audit_export', targetId: job.id, data: { code, rows: Number(job.rows) } });
  }
}
