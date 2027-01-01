import { Injectable } from '@nestjs/common';
import { type AuditExportJobDTO, type PlatformAuditExportQuery } from '@wb/types';
import type { Response } from 'express';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { streamCsv } from '../rows/query/export';
import { AUDIT_EXPORT_JOB_LIMITS, auditContentType, auditFilename } from '../workspace/audit-export';
import { auditExportJobDTO, type JobRow } from '../workspace/audit-export-jobs.service';
import { PlatformAuditExportStorage } from './audit-export-storage';
import { PLATFORM_EXPORT_FAILED_ACTION, PlatformAuditExportRunner } from './audit-export-runner';
import { PlatformAuditService } from './platform-audit.service';
import type { PlatformContext } from './platform-context';

export const PLATFORM_EXPORT_REQUESTED_ACTION = 'platform.audit.export_requested';
export const PLATFORM_EXPORT_DOWNLOADED_ACTION = 'platform.audit.export_downloaded';
export const PLATFORM_EXPORT_DISCARDED_ACTION = 'platform.audit.export_discarded';

/** Parts read per transaction while a download streams. */
const DOWNLOAD_PARTS_PER_READ = 8;
const LIST_LIMIT = 20;
const ADVISORY_KEY = 'platform_audit_export';

// `filter_workspace` is read as `filter_target`: the shared DTO counts "a target filter" and the platform's third filter is a workspace
const COLUMNS = sql`id, format, range_from::text as range_from, range_to::text as range_to, filter_action, filter_actor, filter_workspace as filter_target, status, seq,
  rows::text as rows, bytes::text as bytes, error_code, created_at::text as created_at, started_at::text as started_at, finished_at::text as finished_at,
  expires_at::text as expires_at,
  (status in ('queued', 'running') and updated_at < now() - make_interval(secs => ${AUDIT_EXPORT_JOB_LIMITS.staleSeconds})) as stale,
  (status = 'done' and expires_at <= now()) as expired`;

const iso = (v: string): string => new Date(v).toISOString();

/**
 * Background platform audit export (SP1-05b, platform half): a request becomes a row in `platform_audit_export_jobs`, the runner
 * (`PlatformAuditExportRunner`) writes the file in parts, and the person who asked downloads it until it expires. A job and its file
 * belong to the requester alone (the owner rule of the two tables: `requested_by` is the caller and the caller is still on the platform
 * team): no other staff member, owners included, can list, read or cancel it. Every route needs `view_platform`, checked by the
 * guard and again by the database on each call. At most one unfinished job per person (a unique index).
 */
@Injectable()
export class PlatformAuditExportJobsService {
  constructor(
    private readonly db: DbService,
    private readonly audit: PlatformAuditService,
    private readonly storage: PlatformAuditExportStorage,
    private readonly runner: PlatformAuditExportRunner,
  ) {}

  async request(ctx: PlatformContext, q: PlatformAuditExportQuery): Promise<AuditExportJobDTO> {
    const filters = [q.action, q.actor, q.workspace].filter((v) => v !== undefined).length;
    let dto: AuditExportJobDTO;
    try {
      dto = await this.db.withPlatform(ctx, async (tx) => {
        // one writer at a time for the byte total across staff: the same lock the steps take
        await sql`select pg_advisory_xact_lock(hashtextextended(${ADVISORY_KEY}, 0))`.execute(tx);
        await sql`select private.platform_audit_export_purge_expired()`.execute(tx);
        await this.#reapStale(tx, ctx, ctx.userId);
        const stored = Number((await sql<{ n: string }>`select private.platform_audit_export_stored_bytes()::text as n`.execute(tx)).rows[0]?.n ?? 0);
        if (stored >= AUDIT_EXPORT_JOB_LIMITS.maxWorkspaceBytes) {
          throw new PlatformError('quota_exceeded', 'The platform is holding as many finished audit exports as it can. Download or discard one, or wait for one to expire, then ask again.', {
            reason: 'audit_export_storage',
          });
        }
        const id = (
          await sql<{ id: string }>`insert into public.platform_audit_export_jobs (requested_by, format, range_from, range_to, filter_action, filter_actor, filter_workspace)
                  values (${ctx.userId}::uuid, ${q.format}, ${q.from}::timestamptz, ${q.to}::timestamptz, ${q.action ?? null}, ${q.actor ?? null}, ${q.workspace ?? null}) returning id`.execute(tx)
        ).rows[0].id;
        await this.audit.write(tx, ctx, {
          action: PLATFORM_EXPORT_REQUESTED_ACTION,
          targetType: 'audit_export',
          targetId: id,
          // counts and the range, never a filter value
          data: { from: q.from, to: q.to, format: q.format, filters },
        });
        return auditExportJobDTO(await this.#load(tx, id));
      });
    } catch (e) {
      if (isPgError(e) && e.code === '23505') {
        // the unique index of "one unfinished export per person": a retry of the same request lands here too
        const active = await this.db.withPlatform(ctx, async (tx) => (await sql<{ id: string }>`select id from public.platform_audit_export_jobs where requested_by = ${ctx.userId}::uuid and status in ('queued', 'running') limit 1`.execute(tx)).rows[0]);
        throw new PlatformError('conflict', 'You already have an audit export in progress. Wait for it to finish or cancel it first.', { exportId: active?.id ?? null });
      }
      throw e;
    }
    this.runner.start(dto.id, ctx.userId);
    return dto;
  }

  async list(ctx: PlatformContext): Promise<AuditExportJobDTO[]> {
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<JobRow>`select ${COLUMNS} from public.platform_audit_export_jobs where requested_by = ${ctx.userId}::uuid order by created_at desc, id desc limit ${LIST_LIMIT}`.execute(tx);
      return r.rows.map(auditExportJobDTO);
    });
  }

  async get(ctx: PlatformContext, id: string): Promise<AuditExportJobDTO> {
    return this.db.withPlatform(ctx, async (tx) => auditExportJobDTO(await this.#load(tx, id)));
  }

  /** Cancels an unfinished export, or discards a finished one early (its file is deleted at once and it reads as expired). */
  async discard(ctx: PlatformContext, id: string): Promise<AuditExportJobDTO> {
    return this.db.withPlatform(ctx, async (tx) => {
      const row = await this.#load(tx, id, true);
      if (row.status === 'queued' || row.status === 'running') {
        await sql`update public.platform_audit_export_jobs set status = 'cancelled', finished_at = now(), updated_at = now() where id = ${id}::uuid`.execute(tx);
      } else if (row.status === 'done' && !row.expired) {
        await sql`update public.platform_audit_export_jobs set expires_at = now(), updated_at = now() where id = ${id}::uuid`.execute(tx);
      } else {
        return auditExportJobDTO(row);
      }
      await this.storage.remove(tx, id);
      await this.audit.write(tx, ctx, { action: PLATFORM_EXPORT_DISCARDED_ACTION, targetType: 'audit_export', targetId: id, data: { was: row.status } });
      return auditExportJobDTO(await this.#load(tx, id));
    });
  }

  /** The file, streamed part by part. Gone (404) once expired or discarded; each download is on the trail before the first byte. */
  async download(ctx: PlatformContext, id: string, res: Response): Promise<void> {
    const job = await this.db.withPlatform(ctx, async (tx) => {
      const row = await this.#load(tx, id);
      if (row.status !== 'done' || row.expired) throw notFound();
      await this.audit.write(tx, ctx, { action: PLATFORM_EXPORT_DOWNLOADED_ACTION, targetType: 'audit_export', targetId: id, data: { rows: Number(row.rows), bytes: Number(row.bytes), format: row.format } });
      return row;
    });
    const storage = this.storage;
    const db = this.db;
    async function* parts(): AsyncGenerator<string, void, void> {
      let sent = 0;
      for (let from = 0; from < job.seq; from += DOWNLOAD_PARTS_PER_READ) {
        const texts = await db.withPlatform(ctx, (tx) => storage.read(tx, id, from, DOWNLOAD_PARTS_PER_READ));
        for (const t of texts) {
          sent += 1;
          yield t;
        }
      }
      // discarded or purged while streaming: end the transfer as a failure, never as a complete-looking 200
      if (sent !== job.seq) throw new Error(`platform audit export ${id} lost parts while streaming (${sent} of ${job.seq})`);
    }
    await streamCsv(res, auditFilename('platform', iso(job.range_from), iso(job.range_to), job.format), parts(), auditContentType(job.format));
  }

  async #load(tx: Transaction<DB>, id: string, forUpdate = false): Promise<JobRow> {
    // the owner rule hides other people's jobs: a stranger's id is the same 404 as one that does not exist
    const r = await sql<JobRow>`select ${COLUMNS} from public.platform_audit_export_jobs where id = ${id}::uuid ${forUpdate ? sql`for update` : sql``}`.execute(tx);
    const row = r.rows[0];
    if (!row) throw notFound();
    return row;
  }

  /** Marks the requester's unfinished jobs that nobody has touched for a long time as failed, and frees what they stored. */
  async #reapStale(tx: Transaction<DB>, ctx: PlatformContext, user: string): Promise<void> {
    const dead = await sql<{ id: string; rows: string }>`update public.platform_audit_export_jobs set status = 'failed', error_code = 'abandoned', finished_at = now(), updated_at = now(), seq = 0, bytes = 0
      where requested_by = ${user}::uuid and status in ('queued', 'running') and updated_at < now() - make_interval(secs => ${AUDIT_EXPORT_JOB_LIMITS.staleSeconds}) returning id, rows::text as rows`.execute(tx);
    for (const j of dead.rows) {
      await this.storage.remove(tx, j.id);
      await this.audit.write(tx, ctx, { action: PLATFORM_EXPORT_FAILED_ACTION, targetType: 'audit_export', targetId: j.id, data: { code: 'abandoned', rows: Number(j.rows) } });
    }
  }
}
