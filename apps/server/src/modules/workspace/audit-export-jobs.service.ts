import { Inject, Injectable } from '@nestjs/common';
import { type AuditExportJobDTO, type AuditExportJobStatus, type AuditExportQuery, uuidv7 } from '@wb/types';
import type { Response } from 'express';
import { sql, type Transaction } from 'kysely';
import { isPgError } from '../../db/pg-errors';
import { notFound, PlatformError } from '../../common/errors';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { streamCsv } from '../rows/query/export';
import { AUDIT_EXPORT_JOB_LIMITS, AUDIT_EXPORT_MAX_ROWS, auditContentType, auditExportOverCeiling, auditExportWhere, auditFilename } from './audit-export';
import { AUDIT_EXPORT_STORAGE, type AuditExportStorage } from './audit-export-storage';
import { PermissionService } from './permission.service';

export const AUDIT_EXPORT_JOB_KIND = 'audit_export';
export const AUDIT_EXPORT_REQUESTED_ACTION = 'audit.export_requested';
export const AUDIT_EXPORT_COMPLETED_ACTION = 'audit.export_completed';
export const AUDIT_EXPORT_FAILED_ACTION = 'audit.export_failed';
export const AUDIT_EXPORT_DOWNLOADED_ACTION = 'audit.export_downloaded';
export const AUDIT_EXPORT_DISCARDED_ACTION = 'audit.export_discarded';

/** Parts read per transaction while a download streams. */
const DOWNLOAD_PARTS_PER_READ = 8;
const LIST_LIMIT = 20;

export interface JobRow {
  id: string;
  format: 'csv' | 'jsonl';
  range_from: string;
  range_to: string;
  filter_action: string | null;
  filter_actor: string | null;
  filter_target: string | null;
  status: Exclude<AuditExportJobStatus, 'expired'>;
  seq: number;
  rows: string;
  bytes: string;
  error_code: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  expires_at: string | null;
  stale: boolean;
  expired: boolean;
}

const COLUMNS = sql`id, format, range_from::text as range_from, range_to::text as range_to, filter_action, filter_actor, filter_target, status, seq, rows::text as rows,
  bytes::text as bytes, error_code, created_at::text as created_at, started_at::text as started_at, finished_at::text as finished_at, expires_at::text as expires_at,
  (status in ('queued', 'running') and updated_at < now() - make_interval(secs => ${AUDIT_EXPORT_JOB_LIMITS.staleSeconds})) as stale,
  (status = 'done' and expires_at <= now()) as expired`;

const iso = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

/** The job as the caller sees it: an unfinished job nobody touched is failed (abandoned); a finished file past its expiry is expired. */
export function auditExportJobDTO(r: JobRow): AuditExportJobDTO {
  const abandoned = r.stale;
  return {
    id: r.id,
    status: r.expired ? 'expired' : abandoned ? 'failed' : r.status,
    format: r.format,
    from: iso(r.range_from) as string,
    to: iso(r.range_to) as string,
    filters: [r.filter_action, r.filter_actor, r.filter_target].filter((v) => v !== null).length,
    rows: Number(r.rows),
    bytes: Number(r.bytes),
    errorCode: abandoned ? 'abandoned' : r.error_code,
    createdAt: iso(r.created_at) as string,
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    expiresAt: iso(r.expires_at),
  };
}

/** The privacy-safe description of a job for the audit trail: counts and the range, never a filter value. */
const filterCount = (q: { action?: string | null; actor?: string | null; target?: string | null }): number => [q.action, q.actor, q.target].filter((v) => v != null).length;

/**
 * Background audit export (SP1-05b), workspace side: a request for a range above the synchronous cap becomes a job
 * (`audit_export` on `wb_maintenance`), the consumer writes the file in parts through the storage port, and the person who asked
 * downloads it until it expires. A job and its file belong to the requester alone (the owner rule of `audit_export_jobs`
 * and `audit_export_files`): nobody else can list, read or cancel it, administrators included. Every route needs `view_audit`
 * and `export_data`, checked again on each call, so a demoted person loses access to a file that already exists.
 */
@Injectable()
export class AuditExportJobsService {
  constructor(
    private readonly db: DbService,
    private readonly permissions: PermissionService,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    @Inject(AUDIT_EXPORT_STORAGE) private readonly storage: AuditExportStorage,
  ) {}

  async #require(ctx: TenantContext): Promise<void> {
    await this.permissions.require(ctx, 'view_audit');
    await this.permissions.require(ctx, 'export_data');
  }

  async request(ctx: TenantContext, q: AuditExportQuery): Promise<AuditExportJobDTO> {
    await this.#require(ctx);
    const user = ctx.actor.userId as string;
    const counted = await this.db.withTenant(ctx, async (tx) => {
      const r = await sql<{ n: string }>`select count(*)::text as n from (select 1 from public.audit_log where ${auditExportWhere(ctx.workspaceId, q, null)} limit ${AUDIT_EXPORT_MAX_ROWS + 1}) c`.execute(tx);
      return Number(r.rows[0]?.n ?? 0);
    });
    if (counted > AUDIT_EXPORT_MAX_ROWS) throw auditExportOverCeiling(AUDIT_EXPORT_MAX_ROWS);

    const id = uuidv7();
    try {
      return await this.db.withTenant(ctx, async (tx) => {
        // one writer at a time per workspace for the byte total: the same lock the job slices take (see AuditExportConsumer)
        await sql`select pg_advisory_xact_lock(hashtextextended(${`audit_export:${ctx.workspaceId}`}, 0))`.execute(tx);
        await sql`select private.audit_export_purge_expired(${ctx.workspaceId}::uuid)`.execute(tx);
        await this.#reapStale(tx, ctx.workspaceId, user);
        const stored = Number((await sql<{ n: string }>`select private.audit_export_stored_bytes(${ctx.workspaceId}::uuid)::text as n`.execute(tx)).rows[0]?.n ?? 0);
        if (stored >= AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes) {
          throw new PlatformError('quota_exceeded', 'This workspace is holding as many finished audit exports as it can. Download or discard one, or wait for one to expire, then ask again.', {
            reason: 'audit_export_storage',
          });
        }
        await sql`insert into public.audit_export_jobs (workspace_id, id, requested_by, format, range_from, range_to, filter_action, filter_actor, filter_target)
                  values (${ctx.workspaceId}::uuid, ${id}::uuid, ${user}::uuid, ${q.format}, ${q.from}::timestamptz, ${q.to}::timestamptz,
                          ${q.action ?? null}, ${q.actor ?? null}, ${q.target ?? null})`.execute(tx);
        await this.jobs.enqueue(tx, {
          workspaceId: ctx.workspaceId,
          kind: AUDIT_EXPORT_JOB_KIND,
          jobId: uuidv7(),
          idempotencyKey: `${AUDIT_EXPORT_JOB_KIND}:${id}:0`,
          depth: 0,
          rootRunId: null,
          payload: { exportId: id },
        });
        await writeJobAudit(tx, ctx.workspaceId, user, AUDIT_EXPORT_REQUESTED_ACTION, id, {
          from: q.from,
          to: q.to,
          format: q.format,
          filters: filterCount(q),
          rows: counted,
        });
        return auditExportJobDTO(await this.#load(tx, ctx.workspaceId, id));
      });
    } catch (e) {
      if (isPgError(e) && e.code === '23505') {
        // the unique index of "one unfinished export per person": a retry of the same request lands here too
        const active = await this.db.withTenant(ctx, async (tx) => (await sql<{ id: string }>`select id from public.audit_export_jobs where workspace_id = ${ctx.workspaceId}::uuid and requested_by = ${user}::uuid and status in ('queued', 'running') limit 1`.execute(tx)).rows[0]);
        throw new PlatformError('conflict', 'You already have an audit export in progress. Wait for it to finish or cancel it first.', { exportId: active?.id ?? null });
      }
      throw e;
    }
  }

  async list(ctx: TenantContext): Promise<AuditExportJobDTO[]> {
    await this.#require(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const r = await sql<JobRow>`select ${COLUMNS} from public.audit_export_jobs where workspace_id = ${ctx.workspaceId}::uuid and requested_by = ${ctx.actor.userId as string}::uuid
        order by created_at desc, id desc limit ${LIST_LIMIT}`.execute(tx);
      return r.rows.map(auditExportJobDTO);
    });
  }

  async get(ctx: TenantContext, id: string): Promise<AuditExportJobDTO> {
    await this.#require(ctx);
    return this.db.withTenant(ctx, async (tx) => auditExportJobDTO(await this.#load(tx, ctx.workspaceId, id)));
  }

  /** Cancels an unfinished export, or discards a finished one early (its file is deleted at once and it reads as expired). */
  async discard(ctx: TenantContext, id: string): Promise<AuditExportJobDTO> {
    await this.#require(ctx);
    const user = ctx.actor.userId as string;
    return this.db.withTenant(ctx, async (tx) => {
      const row = await this.#load(tx, ctx.workspaceId, id, true);
      if (row.status === 'queued' || row.status === 'running') {
        await sql`update public.audit_export_jobs set status = 'cancelled', finished_at = now(), updated_at = now() where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx);
      } else if (row.status === 'done' && !row.expired) {
        await sql`update public.audit_export_jobs set expires_at = now(), updated_at = now() where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx);
      } else {
        return auditExportJobDTO(row);
      }
      await this.storage.remove(tx, ctx.workspaceId, id);
      await writeJobAudit(tx, ctx.workspaceId, user, AUDIT_EXPORT_DISCARDED_ACTION, id, { was: row.status });
      return auditExportJobDTO(await this.#load(tx, ctx.workspaceId, id));
    });
  }

  /** The file, streamed part by part. Gone (404) once expired or discarded; each download is on the trail before the first byte. */
  async download(ctx: TenantContext, id: string, res: Response): Promise<void> {
    await this.#require(ctx);
    const user = ctx.actor.userId as string;
    const job = await this.db.withTenant(ctx, async (tx) => {
      const row = await this.#load(tx, ctx.workspaceId, id);
      if (row.status !== 'done' || row.expired) throw notFound();
      await writeJobAudit(tx, ctx.workspaceId, user, AUDIT_EXPORT_DOWNLOADED_ACTION, id, { rows: Number(row.rows), bytes: Number(row.bytes), format: row.format });
      return row;
    });
    const storage = this.storage;
    const db = this.db;
    async function* parts(): AsyncGenerator<string, void, void> {
      let sent = 0;
      for (let from = 0; from < job.seq; from += DOWNLOAD_PARTS_PER_READ) {
        const texts = await db.withTenant(ctx, (tx) => storage.read(tx, ctx.workspaceId, id, from, DOWNLOAD_PARTS_PER_READ));
        for (const t of texts) {
          sent += 1;
          yield t;
        }
      }
      // discarded or purged while streaming: end the transfer as a failure, never as a complete-looking 200
      if (sent !== job.seq) throw new Error(`audit export ${id} lost parts while streaming (${sent} of ${job.seq})`);
    }
    await streamCsv(res, auditFilename('workspace', iso(job.range_from) as string, iso(job.range_to) as string, job.format), parts(), auditContentType(job.format));
  }

  async #load(tx: Transaction<DB>, ws: string, id: string, forUpdate = false): Promise<JobRow> {
    // the owner rule hides other people's jobs: a stranger's id is the same 404 as one that does not exist
    const r = await sql<JobRow>`select ${COLUMNS} from public.audit_export_jobs where workspace_id = ${ws}::uuid and id = ${id}::uuid ${forUpdate ? sql`for update` : sql``}`.execute(tx);
    const row = r.rows[0];
    if (!row) throw notFound();
    return row;
  }

  /** Marks the requester's unfinished jobs that nobody has touched for a long time as failed, and frees what they stored. */
  async #reapStale(tx: Transaction<DB>, ws: string, user: string): Promise<void> {
    const dead = await sql<{ id: string; rows: string }>`update public.audit_export_jobs set status = 'failed', error_code = 'abandoned', finished_at = now(), updated_at = now()
      where workspace_id = ${ws}::uuid and requested_by = ${user}::uuid and status in ('queued', 'running')
        and updated_at < now() - make_interval(secs => ${AUDIT_EXPORT_JOB_LIMITS.staleSeconds}) returning id, rows::text as rows`.execute(tx);
    for (const j of dead.rows) {
      await this.storage.remove(tx, ws, j.id);
      await writeJobAudit(tx, ws, user, AUDIT_EXPORT_FAILED_ACTION, j.id, { code: 'abandoned', rows: Number(j.rows) });
    }
  }
}

/** An audit entry for a job event, in the caller's transaction: counts only. `actor` is the person the export belongs to. */
export async function writeJobAudit(tx: Transaction<DB>, ws: string, actor: string, action: string, exportId: string, data: Record<string, unknown>): Promise<void> {
  await sql`insert into public.audit_log (workspace_id, actor_id, action, target_type, target_id, data)
            values (${ws}::uuid, ${actor}::uuid, ${action}, 'audit_export', ${exportId}, ${JSON.stringify(data)}::jsonb)`.execute(tx);
}
