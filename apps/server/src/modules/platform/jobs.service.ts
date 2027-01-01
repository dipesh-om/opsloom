import { Injectable, Logger } from '@nestjs/common';
import {
  type ErrorCode,
  JobDTOSchema,
  type OutboxBacklogDTO,
  OutboxBacklogDTOSchema,
  type OutboxBacklogQuery,
  type Page,
  type PlatformJobDTO,
  PlatformJobDTOSchema,
  type PlatformJobsQuery,
  type RetryJobsRequest,
  type RetryJobsResultDTO,
} from '@wb/types';
import { sql } from 'kysely';
import { z } from 'zod';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import { EngineService } from '../engine/engine.service';
import { PlatformAuditService } from './platform-audit.service';
import type { PlatformContext } from './platform-context';

const KNOWN_DEAD_REASONS: ReadonlySet<string> = new Set(JobDTOSchema.shape.deadReason.unwrap().options);
const guid = z.guid();

/** `jobs.dead_reason` is free text in SQL; a value the contract does not list reads as the generic `dead_job` (as the tenant ledger does). */
const knownReason = (r: string | null): string | null => (r === null || KNOWN_DEAD_REASONS.has(r) ? r : 'dead_job');

/**
 * Cross-workspace jobs (D5): a metadata list and a bulk retry. The list is `private.platform_jobs` (no payload, result or
 * idempotency key; the error excerpt only under a live grant with an approved hidden-columns flag). Retry groups the ids by each
 * job's own workspace and runs the ledger's retry body in a platform worker transaction for that workspace.
 */
@Injectable()
export class PlatformJobsService {
  readonly #logger = new Logger(PlatformJobsService.name);

  constructor(
    private readonly db: DbService,
    private readonly engine: EngineService,
    private readonly audit: PlatformAuditService,
  ) {}

  /** The outbox backlog per workspace and queue (pending vs dispatched, oldest due pending age): counts and ages only, busiest first. */
  async outbox(ctx: PlatformContext, q: OutboxBacklogQuery): Promise<OutboxBacklogDTO[]> {
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<Record<string, unknown>>`
        select workspace_id::text as "workspaceId", workspace_slug as "workspaceSlug", queue, pending::int as pending, dispatched::int as dispatched,
               oldest_pending_seconds as "oldestPendingSeconds", oldest_dispatched_seconds as "oldestDispatchedSeconds"
        from private.platform_outbox_backlog(${q.queue ?? null}, ${q.limit ?? 50}::int)`.execute(tx);
      return r.rows.map((x) => OutboxBacklogDTOSchema.parse(x));
    });
  }

  async list(ctx: PlatformContext, q: PlatformJobsQuery): Promise<Page<PlatformJobDTO>> {
    if (q.workspace !== undefined && !guid.safeParse(q.workspace).success) throw new PlatformError('validation_failed', 'workspace must be a uuid');
    const limit = q.limit ?? 50;
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<Record<string, unknown> & { cursor: string }>`
        select id::text as id, workspace_id::text as "workspaceId", workspace_slug as "workspaceSlug", kind, queue, status,
               dead_reason as "deadReason", phase, attempts, max_attempts as "maxAttempts",
               to_char(run_after at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as "runAfter", error_code as "errorCode", error_excerpt as "errorExcerpt",
               to_char(created_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as "createdAt", to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as "updatedAt", cursor
        from private.platform_jobs(${q.workspace ?? null}::uuid, ${q.status ?? null}, ${q.queue ?? null}, ${q.kind ?? null}, ${q.before ?? null}, ${limit}::int)`.execute(tx);
      const items = r.rows.map(({ cursor: _c, ...x }) => PlatformJobDTOSchema.parse({ ...x, deadReason: knownReason(x.deadReason as string | null) }));
      return { items, nextCursor: r.rows.length >= limit ? r.rows[r.rows.length - 1].cursor : null };
    });
  }

  /**
   * `{retried, skipped}`: a job of a non-active workspace is skipped with `job_not_retryable` (it would only hold), an unknown id
   * with `not_found`, and a job the ledger refuses (not failed or dead) with its code. One transaction and one
   * `platform.jobs.retry` audit pair per workspace; a skipped job rolls back to a savepoint and does not touch the others.
   */
  async retry(ctx: PlatformContext, body: RetryJobsRequest): Promise<RetryJobsResultDTO> {
    const ids = [...new Set(body.ids.map((i) => i.toLowerCase()))];
    const skipped: Array<{ id: string; code: ErrorCode }> = [];
    const valid = ids.filter((id) => (guid.safeParse(id).success ? true : (skipped.push({ id, code: 'not_found' }), false)));
    const targets = valid.length ? await this.#targets(ctx, valid) : [];
    const byWs = new Map<string, string[]>();
    const known = new Set<string>();
    for (const t of targets) {
      known.add(t.id);
      if (t.workspaceStatus !== 'active') {
        skipped.push({ id: t.id, code: 'job_not_retryable' });
        continue;
      }
      byWs.set(t.workspaceId, [...(byWs.get(t.workspaceId) ?? []), t.id]);
    }
    for (const id of valid) if (!known.has(id)) skipped.push({ id, code: 'not_found' });

    const retried: string[] = [];
    for (const [ws, jobIds] of byWs) {
      const local: Array<{ id: string; code: ErrorCode }> = [];
      let committed: string[] = [];
      try {
        const done = await this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
          local.length = 0; // a re-run starts clean
          // the status may have changed since the target lookup: lock the row and look again, so a suspend cannot slip in after this
          const st = await sql<{ status: string }>`select status from public.workspaces where id = ${ws}::uuid for share`.execute(tx);
          if (st.rows[0]?.status !== 'active') {
            for (const id of jobIds) local.push({ id, code: 'job_not_retryable' });
            return [];
          }
          const ok: string[] = [];
          for (const id of jobIds) {
            await sql`savepoint platform_job_retry`.execute(tx);
            try {
              await this.engine.retryJobInTx(tx, ws, id);
              await sql`release savepoint platform_job_retry`.execute(tx);
              ok.push(id);
            } catch (err) {
              await sql`rollback to savepoint platform_job_retry`.execute(tx);
              if (!(err instanceof PlatformError) || (err.code !== 'job_not_retryable' && err.code !== 'payload_expired' && err.code !== 'not_found' && err.code !== 'conflict')) throw err;
              local.push({ id, code: err.code });
            }
          }
          if (ok.length > 0) {
            await this.audit.writeBoth(tx, ctx, ws, {
              action: 'platform.jobs.retry',
              targetType: 'workspace',
              targetId: ws,
              reason: body.reason,
              data: { ids: ok },
            });
          }
          return ok;
        });
        skipped.push(...local);
        retried.push(...done);
        committed = done;
      } catch (err) {
        // one workspace failing never aborts the rest: its transaction rolled back, so none of its ids were retried
        this.#logger.error(`platform jobs retry failed for workspace ${ws}`, err instanceof Error ? err.stack : String(err));
        skipped.push(...jobIds.map((id) => ({ id, code: 'internal' as ErrorCode })));
      }
      // a push failure after COMMIT never turns a committed retry into a failure
      for (const id of committed) await this.engine.notifyJobRetried(ws, id).catch((e: unknown) => this.#logger.warn(`job retry push failed for ${id}: ${String(e)}`));
    }
    if (retried.length === 0 && skipped.length > 0) {
      // every id was skipped: the attempt still leaves a trace (platform log only; nothing happened in any workspace)
      await this.db.withPlatform(ctx, (tx) =>
        this.audit.write(tx, ctx, {
          action: 'platform.jobs.retry_attempted',
          targetType: 'jobs',
          reason: body.reason,
          data: { requested: ids.length, skipped: skipped.length },
        }),
      );
    }
    return { retried, skipped };
  }

  /** Each id's own workspace and that workspace's status (`platform_admin`); ids that match no job are absent. */
  #targets(ctx: PlatformContext, ids: string[]): Promise<Array<{ id: string; workspaceId: string; workspaceStatus: string }>> {
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<{ id: string; workspaceId: string; workspaceStatus: string }>`
        select id::text as id, workspace_id::text as "workspaceId", workspace_status as "workspaceStatus"
        from private.platform_job_targets(${sql.val(ids)}::uuid[])`.execute(tx);
      return r.rows;
    });
  }
}
