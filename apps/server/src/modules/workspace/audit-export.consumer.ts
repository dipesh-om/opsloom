import { Inject, Injectable } from '@nestjs/common';
import { type AuditEntryDTO, isUuid, type PermissionKey, type QueueMessage, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import type { DB } from '../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { withRole } from '../tables/ddl/ddl-executor';
import { AUDIT_EXPORT_BATCH, AUDIT_EXPORT_JOB_LIMITS, AUDIT_EXPORT_MAX_ROWS, auditChunk, auditExportWhere } from './audit-export';
import { AUDIT_EXPORT_STORAGE, type AuditExportStorage } from './audit-export-storage';
import {
  AUDIT_EXPORT_COMPLETED_ACTION,
  AUDIT_EXPORT_FAILED_ACTION,
  AUDIT_EXPORT_JOB_KIND,
  writeJobAudit,
} from './audit-export-jobs.service';
import { WORKSPACE_AUDIT_COLUMNS } from './audit-export.service';
import { type MemberAuth, resolvePermissions } from './rbac';

const CREATED_AT_TEXT = sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
/** Rows rendered into one stored part (a part holds at most 4 MiB; an audit row is a few hundred bytes). */
const PART_ROWS = 100;
const PART_MAX_BYTES = 4 * 1024 * 1024 - 1;

interface Job {
  id: string;
  requested_by: string;
  format: 'csv' | 'jsonl';
  range_from: string;
  range_to: string;
  filter_action: string | null;
  filter_actor: string | null;
  filter_target: string | null;
  status: 'queued' | 'running';
  cursor: string | null;
  seq: number;
  rows: string;
  bytes: string;
}

/** The job could not go on; the reason becomes `error_code` (a short code, never request text). */
class JobFailed extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * `audit_export` on `wb_maintenance` (SP1-05b), a single-phase handler. One message does a bounded slice of the export in its own
 * transaction: it re-checks that the requester may still export, reads up to `pagesPerMessage` pages after the stored cursor,
 * stores them as parts (cursor, counts and parts commit together, so a crash resumes exactly), and either finishes the job or
 * sends the next message. The job row is locked for the whole slice, so a cancel waits for it and then wins. A job that fails
 * for a known reason (permission gone, file too large, storage full) is marked failed and its parts are deleted; an unexpected
 * error is retried by the runner and, when the message dies, `onDead` marks the job failed.
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [AUDIT_EXPORT_JOB_KIND], perWorkspaceConcurrency: 1 })
export class AuditExportConsumer implements QueueHandler {
  constructor(
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    @Inject(AUDIT_EXPORT_STORAGE) private readonly storage: AuditExportStorage,
  ) {}

  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    const exportId = (msg.payload as { exportId?: unknown } | null)?.exportId;
    if (typeof exportId !== 'string' || !isUuid(exportId)) return undefined; // not ours to guess at
    const ws = msg.workspaceId;
    const tx = ctx.tx;
    return withRole(tx, 'wb_app', async () => {
      // the workspace's byte total is read and extended under one lock, taken before the job row (a request takes them in the same
      // order), so slices of different jobs on any worker cannot both fit into the same last bytes; it lasts to the end of this
      // transaction, which also commits the parts it counted
      await sql`select pg_advisory_xact_lock(hashtextextended(${`audit_export:${ws}`}, 0))`.execute(tx);
      await sql`select private.audit_export_purge_expired(${ws}::uuid)`.execute(tx);
      const job = (
        await sql<Job>`select id, requested_by, format, range_from::text as range_from, range_to::text as range_to, filter_action, filter_actor, filter_target,
                              status, cursor, seq, rows::text as rows, bytes::text as bytes
                         from public.audit_export_jobs
                        where workspace_id = ${ws}::uuid and id = ${exportId}::uuid and status in ('queued', 'running') for update`.execute(tx)
      ).rows[0];
      if (!job) return undefined; // cancelled, finished or gone: the message is stale
      try {
        return await this.#slice(tx, ws, job, msg);
      } catch (e) {
        if (!(e instanceof JobFailed)) throw e;
        await this.#fail(tx, ws, job, e.code);
        return { failed: e.code };
      }
    });
  }

  async onDead(msg: QueueMessage, _error: string, ctx: JobContext): Promise<void> {
    const exportId = (msg.payload as { exportId?: unknown } | null)?.exportId;
    if (typeof exportId !== 'string' || !isUuid(exportId)) return;
    await withRole(ctx.tx, 'wb_app', async () => {
      const job = (
        await sql<Job>`select id, requested_by, format, range_from::text as range_from, range_to::text as range_to, filter_action, filter_actor, filter_target,
                              status, cursor, seq, rows::text as rows, bytes::text as bytes
                         from public.audit_export_jobs
                        where workspace_id = ${msg.workspaceId}::uuid and id = ${exportId}::uuid and status in ('queued', 'running') for update`.execute(ctx.tx)
      ).rows[0];
      if (job) await this.#fail(ctx.tx, msg.workspaceId, job, 'internal');
    });
  }

  async #slice(tx: Transaction<DB>, ws: string, job: Job, msg: QueueMessage): Promise<unknown> {
    if (!(await mayExport(tx, ws, job.requested_by))) throw new JobFailed('forbidden');
    if (job.status === 'queued') {
      await sql`update public.audit_export_jobs set status = 'running', started_at = now(), updated_at = now() where workspace_id = ${ws}::uuid and id = ${job.id}::uuid`.execute(tx);
    }
    const filters = { from: job.range_from, to: job.range_to, action: job.filter_action, actor: job.filter_actor, target: job.filter_target };
    // what the other jobs of the workspace hold, read once per slice; this job's own bytes are counted as they grow
    const others =
      Number((await sql<{ n: string }>`select private.audit_export_stored_bytes(${ws}::uuid)::text as n`.execute(tx)).rows[0]?.n ?? 0) - Number(job.bytes);
    let cursor = job.cursor;
    let seq = job.seq;
    let rows = Number(job.rows);
    let bytes = Number(job.bytes);
    let more = true;
    for (let page = 0; page < AUDIT_EXPORT_JOB_LIMITS.pagesPerMessage && more; page++) {
      const after = cursor ? parseCursor(cursor) : null;
      const read = (
        await sql<AuditEntryDTO>`
          select id, actor_id as "actorId", action, coalesce(target_type, '') as "targetType", target_id as "targetId",
                 data, request_id as "requestId", ${CREATED_AT_TEXT} as "createdAt"
            from public.audit_log
           where ${auditExportWhere(ws, filters, after)}
           order by created_at desc, id desc
           limit ${AUDIT_EXPORT_BATCH + 1}`.execute(tx)
      ).rows;
      const items = read.slice(0, AUDIT_EXPORT_BATCH);
      more = read.length > AUDIT_EXPORT_BATCH;
      if (rows + items.length > AUDIT_EXPORT_MAX_ROWS) throw new JobFailed('too_many_rows');
      // an empty range still gets its CSV header, as the first part
      for (let i = 0; i < Math.max(items.length, 1); i += PART_ROWS) {
        const text = auditChunk(items.slice(i, i + PART_ROWS), job.format, WORKSPACE_AUDIT_COLUMNS, seq === 0);
        if (!text) break;
        const size = Buffer.byteLength(text, 'utf8');
        if (size > PART_MAX_BYTES || bytes + size > AUDIT_EXPORT_JOB_LIMITS.maxFileBytes) throw new JobFailed('file_too_large');
        if (others + bytes + size > AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes) throw new JobFailed('quota_exceeded');
        await this.storage.append(tx, { workspaceId: ws, jobId: job.id, requestedBy: job.requested_by }, seq, text);
        seq += 1;
        bytes += size;
      }
      rows += items.length;
      const last = items[items.length - 1];
      if (last) cursor = `${last.createdAt}|${last.id}`;
    }
    if (more) {
      await sql`update public.audit_export_jobs set cursor = ${cursor}, seq = ${seq}, rows = ${rows}, bytes = ${bytes}, updated_at = now()
                 where workspace_id = ${ws}::uuid and id = ${job.id}::uuid`.execute(tx);
      await this.jobs.enqueue(tx, {
        workspaceId: ws,
        kind: AUDIT_EXPORT_JOB_KIND,
        jobId: uuidv7(),
        idempotencyKey: `${AUDIT_EXPORT_JOB_KIND}:${job.id}:${seq}`,
        depth: 0,
        rootRunId: null,
        payload: { exportId: job.id },
        ...(msg.traceId ? { traceId: msg.traceId } : {}),
      });
      return { rows, more: true };
    }
    await sql`update public.audit_export_jobs
                 set status = 'done', cursor = ${cursor}, seq = ${seq}, rows = ${rows}, bytes = ${bytes}, updated_at = now(), finished_at = now(),
                     expires_at = now() + make_interval(days => ${AUDIT_EXPORT_JOB_LIMITS.retentionDays})
               where workspace_id = ${ws}::uuid and id = ${job.id}::uuid`.execute(tx);
    await writeJobAudit(tx, ws, job.requested_by, AUDIT_EXPORT_COMPLETED_ACTION, job.id, {
      from: job.range_from,
      to: job.range_to,
      format: job.format,
      filters: [job.filter_action, job.filter_actor, job.filter_target].filter((v) => v !== null).length,
      rows,
      bytes,
    });
    return { rows, done: true };
  }

  async #fail(tx: Transaction<DB>, ws: string, job: Job, code: string): Promise<void> {
    await this.storage.remove(tx, ws, job.id);
    await sql`update public.audit_export_jobs set status = 'failed', error_code = ${code}, finished_at = now(), updated_at = now(), seq = 0, bytes = 0
               where workspace_id = ${ws}::uuid and id = ${job.id}::uuid`.execute(tx);
    await writeJobAudit(tx, ws, job.requested_by, AUDIT_EXPORT_FAILED_ACTION, job.id, { code, rows: Number(job.rows) });
  }
}

function parseCursor(cursor: string): { at: string; id: string } {
  const [at, id] = cursor.split('|');
  return { at, id };
}

/** Does the person who asked still hold `view_audit` and `export_data` in the workspace (an active member; owner and admin hold all)? */
async function mayExport(tx: Transaction<DB>, ws: string, user: string): Promise<boolean> {
  const m = (
    await sql<{ role: MemberAuth['role']; role_keys: string[]; status: MemberAuth['status'] }>`
      select role, role_keys, status from public.workspace_members where workspace_id = ${ws}::uuid and user_id = ${user}::uuid`.execute(tx)
  ).rows[0];
  if (!m || m.status !== 'active') return false;
  const roles = (
    await sql<{ key: string; permissions: PermissionKey[] }>`
      select key, permissions from public.workspace_roles where workspace_id = ${ws}::uuid and key = any(${[m.role, ...m.role_keys]}::text[])`.execute(tx)
  ).rows;
  const held = resolvePermissions({ userId: user, role: m.role, roleKeys: m.role_keys, status: m.status }, roles);
  return held.includes('view_audit') && held.includes('export_data');
}
