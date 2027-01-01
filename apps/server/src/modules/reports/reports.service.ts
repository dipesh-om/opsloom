import { Inject, Injectable } from '@nestjs/common';
import {
  type ColumnType,
  REPORT_KEY_RE,
  REPORT_LIMITS,
  type ReportCreateRequest,
  type ReportDefinition,
  type ReportDefinitionPutRequest,
  type ReportDefinitionSaveDTO,
  type ReportDTO,
  type ReportListQuery,
  type ReportProblem,
  type ReportRefreshDTO,
  type ReportScheduleRequest,
  type ReportStatus,
  type ReportSummaryDTO,
  type TableMeta,
  uuidv7,
} from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { notFound, PlatformError } from '../../common/errors';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import type { PostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import type { DB, Reports } from '../../db/schema.generated';
import { withRole } from '../tables/ddl/ddl-executor';
import { hasPermission } from '../tables/permission';
import { writeDdlAudit } from '../tables/ddl-audit';
import { TableCatalog } from '../tables/table-catalog';
import { AuditService } from '../workspace/audit.service';
import {
  type CatalogTable,
  catalogOf,
  definitionHash,
  type ResolveCatalog,
  type ResolvedDefinition,
  resolveDefinition,
  toKeyForm,
} from './definition';
import { refreshOnChangeAllowed } from './compiler/state-time';
import { ReportBuilder, tablesOf } from './report-builder';
import { lockReport } from './report-lock';
import { assertScheduleInterval } from './report-schedule';
import { ReportAccessService } from './report-access';
import { blankingOf, blankingOfMany, rebuildNeeded } from './report-overrides';
import { isHiddenLevel } from './report-owner-access';
import { reportObjects, reviewSql } from './report-sql';

type ReportRow = Selectable<Reports>;

const iso = (v: Date | string | null): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * ReportsService (Track AN Task 19, spec §9.2): CRUD and definition resolution. Permissions (`manage_reports`) are enforced
 * by `@RequirePermission` on the routes; every query is `workspace_id`-scoped on top of the tenant wall. The build, refresh,
 * schedule and access are later tasks. Deleting is a soft delete of the row; dropping the objects is Task 23.
 */
function refuseOverridden(): PlatformError {
  return new PlatformError('forbidden', 'This report hides small groups from some readers; only an owner, an admin or someone who can read every column it uses may change its definition.', { reason: 'definition_changed_overridden' });
}

/** The normalised cron and its next firing; throws 422 `invalid_config` for a cron that does not parse or fires too often. */
function scheduleOf(req: ReportScheduleRequest): { cron: string | null; next: Date | null } {
  const cron = req.cron === null ? null : req.cron.trim().split(/\s+/).join(' ');
  return { cron, next: cron === null ? null : assertScheduleInterval(cron, new Date()) };
}

function assertReportKey(key: string): void {
  if (!REPORT_KEY_RE.test(key)) {
    throw new PlatformError('invalid_key', 'Report keys start with a lowercase letter and use a-z, 0-9 and single _ (2–40 characters)', {
      pattern: REPORT_KEY_RE.source,
    });
  }
}

@Injectable()
export class ReportsService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly tables: TableCatalog,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    private readonly builder: ReportBuilder,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    private readonly reportAccess: ReportAccessService,
  ) {}

  /**
   * Any member. With `manage_reports` every report; without it, only the reports the caller may read now (the same check as a read, so a report
   * the caller has no grant on, or that is not built, is absent). Not behind the flag, so an admin can see the page before the flag is on (plan Task 19).
   */
  list(ctx: TenantContext, q: ReportListQuery): Promise<ReportSummaryDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const manager = await hasPermission(tx, ctx.workspaceId, 'manage_reports');
      const where = [sql`r.workspace_id = ${ctx.workspaceId}::uuid`, sql`r.deleted_at is null`];
      if (q.status) where.push(sql`r.status = ${q.status}`);
      if (q.q) {
        const like = `%${escapeLike(q.q)}%`;
        where.push(sql`(r.key ilike ${like} or r.name ilike ${like})`);
      }
      const rows = (
        await sql<{
          id: string; key: string; name: string; description: string | null; source: string | null; status: ReportStatus;
          last_refresh_at: Date | null; next_refresh_at: Date | null; last_refresh_rows: string | null; source_table_ids: string[] | null;
          live: boolean; built_blank: unknown;
        }>`
          select r.source_table_ids, (r.live_definition is not null) as live, r.built_blank, r.id, r.key, r.name, r.description, t.key as source, r.status, r.last_refresh_at, r.next_refresh_at, r.last_refresh_rows
          from public.reports r
          left join public.data_tables t on t.workspace_id = r.workspace_id and t.id::text = r.definition #>> '{source,tableId}'
          where ${sql.join(where, sql` and `)}
          order by lower(r.name), r.id`.execute(tx)
      ).rows;
      // a report that reads a table the caller cannot view is not listed (404 on get, so absent here)
      const viewable = new Map<string, boolean>();
      const canView = async (id: string): Promise<boolean> => {
        if (!viewable.has(id)) viewable.set(id, (await this.#table(tx, ctx, id, true))?.canView ?? true);
        return viewable.get(id) as boolean;
      };
      const visible: typeof rows = [];
      for (const r of rows) {
        let ok = true;
        for (const id of r.source_table_ids ?? []) ok = ok && (await canView(id));
        // a reader without `manage_reports` sees a report only if a read of it would pass (a grant, a built view, the flag on)
        if (ok && !manager) {
          try {
            await this.reportAccess.authorize(tx, ctx, r.id);
          } catch (e) {
            if (!(e instanceof PlatformError)) throw e;
            ok = false;
          }
        }
        if (ok) visible.push(r);
      }
      const plans = await blankingOfMany(tx, ctx.workspaceId, visible.filter((r) => r.live).map((r) => r.id));
      return visible.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        description: r.description,
        source: r.source ?? '',
        status: r.status,
        lastRefreshAt: iso(r.last_refresh_at),
        nextRefreshAt: iso(r.next_refresh_at),
        rows: r.last_refresh_rows === null ? null : Number(r.last_refresh_rows),
        rebuildRequired: r.live && rebuildNeeded(r.built_blank, plans.get(r.id)),
      }));
    });
  }

  /**
   * `manage_reports`. 409 `duplicate_key`, 422 `invalid_key`, 422 `invalid_definition` (`details.problems`), 429
   * `quota_exceeded` at 50 reports. Creates a draft.
   */
  async create(ctx: TenantContext, req: ReportCreateRequest): Promise<ReportDTO> {
    assertReportKey(req.key);
    return this.db.withTenant(ctx, async (tx) => (await this.createInTx(tx, ctx, req)).report);
  }

  /**
   * Transaction-composable `create`: NO permission check (the route checks `manage_reports`; a caller of this helper must have checked it,
   * or be a config apply, whose gate has checked). Same errors as `create`. Lock order: the workspace's reports advisory lock (parent: it serialises the
   * count and the insert) FIRST, then the new row. No post-commit work: a create queues no build (a build is `build`, which enqueues its
   * job in its own transaction), so `post` is empty and exists for the shared shape.
   */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, req: ReportCreateRequest): Promise<{ report: ReportDTO; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    assertReportKey(req.key);
    try {
      // serialises the count and the insert of one workspace's creates
      await sql`select pg_advisory_xact_lock(hashtextextended(${`reports:${ctx.workspaceId}`}, 0))`.execute(tx);
      const n = (
        await sql<{ n: number }>`select count(*)::int as n from public.reports where workspace_id = ${ctx.workspaceId}::uuid and deleted_at is null`.execute(tx)
      ).rows[0].n;
      if (n >= REPORT_LIMITS.maxReportsPerWorkspace) {
        throw new PlatformError('quota_exceeded', `A workspace holds at most ${REPORT_LIMITS.maxReportsPerWorkspace} reports.`, {
          quota: 'max_reports',
          limit: REPORT_LIMITS.maxReportsPerWorkspace,
        });
      }
      const { resolved, sourceTableIds } = await this.#resolve(tx, ctx, req.definition);
      const row = await tx
        .insertInto('reports')
        .values({
          workspace_id: ctx.workspaceId,
          key: req.key,
          name: req.name,
          description: req.description ?? null,
          definition: JSON.stringify(resolved),
          source_table_ids: sql`${sourceTableIds}::uuid[]` as never,
          created_by: ctx.actor.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.write(tx, ctx, { action: 'report.create', targetType: 'report', targetId: row.id, data: { key: row.key, name: row.name } });
      return { report: await this.#dto(tx, ctx, row), post: [] };
    } catch (e) {
      if (isPgError(e) && e.code === '23505') throw new PlatformError('duplicate_key', `A report with the key "${req.key}" already exists.`, { key: req.key });
      throw e;
    }
  }

  /** `manage_reports`, flag on. A deleted column or table shows up in `problems`; the read never fails on it. */
  get(ctx: TenantContext, id: string): Promise<ReportDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#assertEnabled(tx, ctx);
      return this.#dto(tx, ctx, await this.#row(tx, ctx, id), true);
    });
  }

  /**
   * `manage_reports`, flag on. Optimistic concurrency: `lockVersion` must be the stored one, else 409 `conflict`
   * (`details.lockVersion` is the current). A definition that does not resolve is refused as a whole (422
   * `invalid_definition`): the id form cannot be stored. Never changes `status`: whether the draft differs from what was
   * built is `draftDiffers` on the DTO, computed on read.
   */
  put(ctx: TenantContext, id: string, req: ReportDefinitionPutRequest): Promise<ReportDefinitionSaveDTO> {
    return this.db.withTenant(ctx, async (tx) => (await this.putInTx(tx, ctx, id, req)).save);
  }

  /**
   * Transaction-composable `put`: NO permission check (the route checks `manage_reports`; a caller of this helper must have checked it). The reports flag (404), the lock version (409), the viewability and the small-group override guard still apply.
   * Lock order: the report's advisory lock `report:<id>` (the key the build swap and the delete take; re-entrant), then the `reports` row (`for update`),
   * both BEFORE the definition, the overrides or the tables are read; no table, module or workflow row is locked under it (see `report-lock.ts` for the
   * global order). No post-commit work:
   * a definition save never builds (`draftDiffers` is computed on read), so `post` is empty and exists for the shared shape.
   */
  async putInTx(tx: Transaction<DB>, ctx: TenantContext, id: string, req: ReportDefinitionPutRequest): Promise<{ save: ReportDefinitionSaveDTO; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    await lockReport(tx, id);
    await this.#assertEnabled(tx, ctx);
    const row = await this.#row(tx, ctx, id, true);
    if (row.lock_version !== req.lockVersion) {
      throw new PlatformError('conflict', 'This report was changed by someone else; reload it.', { reason: 'stale_lock_version', lockVersion: row.lock_version });
    }
    await this.#assertViewable(tx, ctx, row);
    const guard = await this.#overrideGuard(tx, ctx, row);
    let resolvedOut: { resolved: ResolvedDefinition; sourceTableIds: string[] };
    try {
      resolvedOut = await this.#resolve(tx, ctx, req.definition);
    } catch (e) {
      if (guard?.by === null) throw refuseOverridden(); // an editor who cannot read the hidden columns gets the 403, not the resolver's problems
      throw e;
    }
    const { resolved, sourceTableIds } = resolvedOut;
    const changed = guard !== null && definitionHash(resolved) !== definitionHash(row.definition as unknown as ResolvedDefinition);
    if (changed && guard.by === null) throw refuseOverridden();
    const updated = await tx
      .updateTable('reports')
      .set({
        definition: JSON.stringify(resolved),
        source_table_ids: sql`${sourceTableIds}::uuid[]` as never,
        lock_version: sql`lock_version + 1`,
        updated_at: sql`now()`,
      })
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', id)
      .where('lock_version', '=', req.lockVersion)
      .returningAll()
      .executeTakeFirst();
    if (!updated) throw new PlatformError('conflict', 'This report was changed by someone else; reload it.', { reason: 'stale_lock_version' });
    await this.audit.write(tx, ctx, { action: 'report.update', targetType: 'report', targetId: id, data: { key: updated.key, lockVersion: updated.lock_version } });
    if (changed) {
      await this.audit.write(tx, ctx, { action: 'report.definition_changed_overridden', targetType: 'report', targetId: id, data: { key: updated.key, by: guard.by, from: definitionHash(row.definition as unknown as ResolvedDefinition), to: definitionHash(resolved) } });
    }
    const report = await this.#dto(tx, ctx, updated, true);
    return { save: { report, problems: report.problems ?? [] }, post: [] };
  }

  /**
   * `manage_reports`, flag on. Drops the objects, then soft-deletes the row (204; the key is free again), all in one `withDdl`
   * transaction that holds the `reports` row lock: `__v`, `r_<key>` and the build-time copies go BEFORE `deleted_at` is set.
   * A queued refresh is cancelled (`skipped`); a running one is 409 `conflict` (`reason: 'refresh_running'`): its job
   * would otherwise recreate objects, and the swap re-checks `deleted_at` under the same row lock in any case.
   */
  async delete(ctx: TenantContext, id: string): Promise<void> {
    await this.db.withDdl(ctx, `report:${id.toLowerCase()}`, (tx) => this.deleteInTx(tx, ctx, id));
  }

  /**
   * Transaction-composable `delete`, for the caller's `withDdl` transaction: NO permission check (the route checks `manage_reports`; a caller
   * of this helper must have checked it, or be a config apply, whose gate has checked). The reports flag (404) and the running-refresh refusal (409) still
   * apply. It switches the role itself (`wb_app` for the catalogue rows, `wb_ddl` for the drops and the audit), so it runs from either base
   * role. Lock order: the report's DDL advisory lock `report:<id>` (the key the public `delete` and the build swap use; re-entrant when the
   * caller's `withDdl` was keyed by it) FIRST, then the `reports` row (`for update`), then its refresh row; the objects are dropped BEFORE
   * `deleted_at` is set. A caller composing a delete with other changes to the same report should delete it FIRST, because the build swap
   * takes advisory lock then row. No post-commit work (nothing is queued): `post` is empty and exists for the shared shape.
   */
  async deleteInTx(tx: Transaction<DB>, ctx: TenantContext, id: string): Promise<{ post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    await lockReport(tx, id);
    const row = await withRole(tx, 'wb_app', async () => {
      await this.#assertEnabled(tx, ctx);
      const r = await this.#row(tx, ctx, id, true);
      const active = (
        await sql<{ id: string; status: string }>`
          select id, status from public.report_refreshes
           where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid and status in ('queued', 'running') for update`.execute(tx)
      ).rows[0];
      if (active?.status === 'running') {
        throw new PlatformError('conflict', 'The report is being built or refreshed; try again in a few minutes.', { reason: 'refresh_running', refreshId: active.id });
      }
      if (active) {
        await sql`update public.report_refreshes set status = 'skipped', finished_at = now(),
                         error = '{"code":"cancelled","message":"the report was deleted"}'::jsonb
                   where workspace_id = ${ctx.workspaceId}::uuid and id = ${active.id}::uuid`.execute(tx);
      }
      return r;
    });
    await withRole(tx, 'wb_ddl', async () => {
      await this.builder.dropObjects(tx, ctx.workspaceId, row.key);
      await withRole(tx, 'wb_app', async () => {
        await tx.updateTable('reports').set({ deleted_at: sql`now()`, next_refresh_at: null, updated_at: sql`now()` }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      });
      if (row.live_definition) await this.builder.dropUnusedChangeTriggers(tx, ctx.workspaceId, tablesOf(row.live_definition as unknown as ResolvedDefinition));
      await writeDdlAudit(tx, ctx, { action: 'report.delete', targetType: 'report', targetId: id, data: { key: row.key } });
    });
    return { post: [] };
  }

  /**
   * `manage_reports`, flag on. 202 `{refreshId}`: queues `build_report` (a build with one already queued or running returns that
   * refresh). 422 `invalid_definition` when the stored draft no longer resolves or compile fails, 422 `report_too_large` when
   * the planner estimate is above the limit (checked here with the same EXPLAIN as the job, so the caller sees it at once).
   * The first build sets `status = 'building'`; a rebuild keeps serving the old view until the swap.
   */
  async build(ctx: TenantContext, id: string): Promise<{ refreshId: string }> {
    const { select } = await this.db.withTenant(ctx, async (tx) => {
      await this.#assertEnabled(tx, ctx);
      const row = await this.#row(tx, ctx, id);
      await this.#assertViewable(tx, ctx, row);
      const stored = row.definition as unknown as ResolvedDefinition;
      const { problems } = toKeyForm(stored, await this.#loadById(tx, ctx, stored, true));
      if (problems.length > 0) throw new PlatformError('invalid_definition', 'The report definition has problems.', { problems });
      return { select: (await this.builder.compile(tx, ctx.workspaceId, row, row.created_by)).compiled.selectSql };
    });
    await this.builder.assertSize(ctx.workspaceId, select, { acquireTimeoutMs: 5_000 });
    return this.db.withTenant(ctx, async (tx) => {
      const row = await this.#row(tx, ctx, id, true);
      const existing = await this.#activeRefresh(tx, ctx, id);
      if (existing) return { refreshId: existing };
      const refreshId = uuidv7();
      await tx
        .insertInto('report_refreshes')
        .values({ workspace_id: ctx.workspaceId, id: refreshId, report_id: id, trigger: 'build', status: 'queued', requested_by: ctx.actor.userId })
        .execute();
      if (row.live_definition === null) {
        await tx.updateTable('reports').set({ status: 'building', updated_at: sql`now()` }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      }
      await this.jobs.enqueue(tx, {
        workspaceId: ctx.workspaceId,
        kind: 'build_report',
        jobId: uuidv7(),
        idempotencyKey: `build_report:${refreshId}`,
        depth: 0,
        rootRunId: null,
        payload: { reportId: id, refreshId },
      });
      return { refreshId };
    });
  }

  /** `manage_reports`, flag on. `{sql}`: the generated SELECT and the DDL of a build, for review. */
  sql(ctx: TenantContext, id: string): Promise<{ sql: string }> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#assertEnabled(tx, ctx);
      const row = await this.#row(tx, ctx, id);
      await this.#assertViewable(tx, ctx, row);
      const stored = row.definition as unknown as ResolvedDefinition;
      const { problems } = toKeyForm(stored, await this.#loadById(tx, ctx, stored, true));
      if (problems.length > 0) throw new PlatformError('invalid_definition', 'The report definition has problems.', { problems });
      const { compiled, schema } = await this.builder.compile(tx, ctx.workspaceId, row);
      return { sql: reviewSql(reportObjects(schema, row.key), ctx.workspaceId, compiled.selectSql, compiled.dimensionColumns) };
    });
  }

  /**
   * `manage_reports`, flag on. 200 the schedule: a five-field cron read in IST (null clears it), `refreshOnChange` and the debounce. 422
   * `invalid_config` for a cron that does not parse, fires more often than every 15 minutes anywhere in its next 10 firings, or for
   * `refreshOnChange` on a source that does not offer it (time-in-state). `next_refresh_at` is set for a built report, cleared otherwise.
   */
  putSchedule(ctx: TenantContext, id: string, req: ReportScheduleRequest): Promise<ReportDTO> {
    const sched = scheduleOf(req); // an invalid cron is refused before any transaction opens
    return this.db.withTenant(ctx, async (tx) => (await this.#putScheduleIn(tx, ctx, id, req, sched)).report);
  }

  /**
   * Transaction-composable `putSchedule`: NO permission check (the route checks `manage_reports`; a caller of this helper must have checked it,
   * or be a config apply, whose gate has checked). The cron validation (422 `invalid_config`), the reports flag (404) and viewability still apply. Lock order:
   * the report's advisory lock `report:<id>`, then the `reports` row (`for update`, parent of its schedule columns), both BEFORE the status and the live
   * definition are read. No
   * post-commit work: the schedule is picked up by the scheduler from the committed row, so `post` is empty and exists for the shared shape.
   */
  putScheduleInTx(tx: Transaction<DB>, ctx: TenantContext, id: string, req: ReportScheduleRequest): Promise<{ report: ReportDTO; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    return this.#putScheduleIn(tx, ctx, id, req, scheduleOf(req));
  }

  async #putScheduleIn(tx: Transaction<DB>, ctx: TenantContext, id: string, req: ReportScheduleRequest, { cron, next }: { cron: string | null; next: Date | null }): Promise<{ report: ReportDTO; post: PostCommit[] }> {
    await lockReport(tx, id);
    await this.#assertEnabled(tx, ctx);
    const row = await this.#row(tx, ctx, id, true);
    await this.#assertViewable(tx, ctx, row);
    if (req.refreshOnChange && !refreshOnChangeAllowed((row.live_definition ?? row.definition) as unknown as ResolvedDefinition)) {
      throw new PlatformError('invalid_config', 'Refresh on change is not available for a time-in-state report; schedule it instead.', { field: 'refreshOnChange' });
    }
    const updated = await tx
      .updateTable('reports')
      .set({
        schedule_cron: cron,
        refresh_on_change: req.refreshOnChange,
        ...(req.debounceSeconds !== undefined ? { debounce_seconds: req.debounceSeconds } : {}),
        // a report that is not built yet (or failed for good) starts its schedule when it is built / refreshed again
        next_refresh_at: next !== null && row.live_definition !== null && row.status === 'ready' ? next : null,
        updated_at: sql`now()`,
      })
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.write(tx, ctx, { action: 'report.schedule', targetType: 'report', targetId: id, data: { key: updated.key, cron, refreshOnChange: req.refreshOnChange } });
    return { report: await this.#dto(tx, ctx, updated, true), post: [] };
  }

  /**
   * `manage_reports`, flag on. 202 the refresh: the active one when a build or refresh is already queued or running, else a new
   * `manual` refresh (1 per report per minute, 20 per workspace per hour: 429 `rate_limited`). 409 `report_not_ready` while
   * the report has never been built.
   */
  refresh(ctx: TenantContext, id: string): Promise<ReportRefreshDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#assertEnabled(tx, ctx);
      const row = await this.#row(tx, ctx, id, true);
      await this.#assertViewable(tx, ctx, row);
      const active = await this.#refreshRows(tx, ctx, id, sql`and status in ('queued', 'running')`);
      if (active[0]) return active[0];
      if (row.live_definition === null) throw new PlatformError('report_not_ready', 'The report has not been built yet; build it first.', { status: row.status });
      const perReport = (
        await sql<{ n: number }>`select count(*)::int as n from public.report_refreshes
          where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid and trigger = 'manual' and created_at > now() - interval '1 minute'`.execute(tx)
      ).rows[0].n;
      if (perReport >= REPORT_LIMITS.manualRefreshPerReportPerMinute) {
        throw new PlatformError('rate_limited', 'This report was just refreshed; try again in a minute.', { limit: 'report', retryAfterSeconds: 60 });
      }
      const perWorkspace = (
        await sql<{ n: number }>`select count(*)::int as n from public.report_refreshes
          where workspace_id = ${ctx.workspaceId}::uuid and trigger = 'manual' and created_at > now() - interval '1 hour'`.execute(tx)
      ).rows[0].n;
      if (perWorkspace >= REPORT_LIMITS.manualRefreshPerWorkspacePerHour) {
        throw new PlatformError('rate_limited', 'Too many refreshes in this workspace; try again later.', { limit: 'workspace', retryAfterSeconds: 3600 });
      }
      const refreshId = uuidv7();
      await tx
        .insertInto('report_refreshes')
        .values({ workspace_id: ctx.workspaceId, id: refreshId, report_id: id, trigger: 'manual', status: 'queued', requested_by: ctx.actor.userId })
        .execute();
      await this.jobs.enqueue(tx, {
        workspaceId: ctx.workspaceId,
        kind: 'refresh_report',
        jobId: uuidv7(),
        idempotencyKey: `refresh_report:${refreshId}`,
        depth: 0,
        rootRunId: null,
        payload: { reportId: id, refreshId },
      });
      return (await this.#refreshRows(tx, ctx, id, sql`and id = ${refreshId}::uuid`))[0];
    });
  }

  /** `manage_reports`, flag on. The report's last 50 refreshes, newest first. */
  refreshes(ctx: TenantContext, id: string): Promise<ReportRefreshDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#assertEnabled(tx, ctx);
      await this.#assertViewable(tx, ctx, await this.#row(tx, ctx, id));
      return this.#refreshRows(tx, ctx, id, sql``, 50);
    });
  }

  async #refreshRows(tx: Transaction<DB>, ctx: TenantContext, reportId: string, extra: ReturnType<typeof sql>, limit = 1): Promise<ReportRefreshDTO[]> {
    const rows = (
      await sql<{
        id: string; report_id: string; trigger: ReportRefreshDTO['trigger']; status: ReportRefreshDTO['status']; requested_by: string | null;
        started_at: Date | null; finished_at: Date | null; rows: string | null; ms: number | null; error: { code: string; message: string } | null; created_at: Date;
      }>`
        select id, report_id, trigger, status, requested_by, started_at, finished_at, rows, ms, error, created_at
          from public.report_refreshes
         where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${reportId}::uuid ${extra}
         order by created_at desc, id desc limit ${limit}`.execute(tx)
    ).rows;
    return rows.map((r) => ({
      id: r.id,
      reportId: r.report_id,
      trigger: r.trigger,
      status: r.status,
      requestedBy: r.requested_by,
      startedAt: iso(r.started_at),
      finishedAt: iso(r.finished_at),
      rows: r.rows === null ? null : Number(r.rows),
      ms: r.ms,
      error: r.error,
      createdAt: iso(r.created_at) as string,
    }));
  }

  async #activeRefresh(tx: Transaction<DB>, ctx: TenantContext, reportId: string): Promise<string | null> {
    const r = await sql<{ id: string }>`
      select id from public.report_refreshes where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${reportId}::uuid and status in ('queued', 'running')`.execute(tx);
    return r.rows[0]?.id ?? null;
  }

  // ---------------------------------------------------------------------------------------------------------------

  /** 404 unless `settings.reports.enabled` is true (the reports flag, spec §11.1). */
  async #assertEnabled(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
    const r = await sql<{ on: boolean }>`
      select coalesce(settings #>> '{reports,enabled}' = 'true', false) as on from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx);
    if (r.rows[0]?.on !== true) throw notFound();
  }

  async #row(tx: Transaction<DB>, ctx: TenantContext, id: string, forUpdate = false): Promise<ReportRow> {
    const q = tx.selectFrom('reports').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).where('deleted_at', 'is', null);
    const row = await (forUpdate ? q.forUpdate() : q).executeTakeFirst();
    if (!row) throw notFound();
    return row;
  }

  /** 404 when the caller cannot view a table the report reads (the report is not theirs to see). A deleted table does not hide it. */
  async #assertViewable(tx: Transaction<DB>, ctx: TenantContext, row: ReportRow): Promise<void> {
    const catalog = await this.#loadById(tx, ctx, row.definition as unknown as ResolvedDefinition, true);
    for (const id of row.source_table_ids ?? []) if (catalog.byId(id)?.canView === false) throw notFound();
  }

  async #dto(tx: Transaction<DB>, ctx: TenantContext, row: ReportRow, guard = false): Promise<ReportDTO> {
    const stored = row.definition as unknown as ResolvedDefinition;
    const catalog = await this.#loadById(tx, ctx, stored, guard);
    if (guard) for (const id of row.source_table_ids ?? []) if (catalog.byId(id)?.canView === false) throw notFound();
    const { definition, problems } = toKeyForm(stored, catalog);
    return {
      id: row.id,
      key: row.key,
      name: row.name,
      description: row.description,
      definition,
      status: row.status as ReportStatus,
      liveHash: row.live_hash,
      draftDiffers: row.live_hash !== null && definitionHash(stored) !== row.live_hash,
      schedule: row.schedule_cron,
      refreshOnChange: row.refresh_on_change,
      debounceSeconds: row.debounce_seconds,
      lastRefresh: row.last_refresh_at ? { at: iso(row.last_refresh_at) as string, rows: row.last_refresh_rows === null ? null : Number(row.last_refresh_rows), ms: row.last_refresh_ms } : null,
      lastRefreshAt: iso(row.last_refresh_at),
      nextRefreshAt: iso(row.next_refresh_at),
      lockVersion: row.lock_version,
      rebuildRequired: await this.#rebuildRequired(tx, ctx.workspaceId, row),
      problems,
    };
  }

  /**
   * Design note B2: while a report has overrides, a change to its definition is for the workspace owner or admin, or for someone who
   * can read every column the stored definition reads (so a k reader who also holds `manage_reports` cannot regroup and rebuild to
   * subtract successive patterns). `null`: no overrides, no guard; otherwise who may edit (`by` is null when this actor may not).
   */
  async #overrideGuard(tx: Transaction<DB>, ctx: TenantContext, row: ReportRow): Promise<{ by: 'admin' | 'reader' | null } | null> {
    const any = await sql`select 1 from public.report_measure_overrides where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${row.id}::uuid limit 1`.execute(tx);
    if (any.rows.length === 0) return null;
    if (ctx.actor.roles.includes('owner') || ctx.actor.roles.includes('admin')) return { by: 'admin' };
    if (!(await this.reportAccess.readsEveryColumn(tx, ctx, row))) return { by: null };
    return { by: 'reader' };
  }

  /** A live build exists and the k_min blanking now in force is not what it was made with (an override or the floor changed). */
  async #rebuildRequired(tx: Transaction<DB>, workspaceId: string, row: Pick<ReportRow, 'id' | 'live_definition' | 'built_blank'>): Promise<boolean> {
    if (row.live_definition === null) return false;
    const plan = await blankingOf(tx, workspaceId, row.id);
    return rebuildNeeded(row.built_blank, plan);
  }

  /** Key form → id form, or 422 `invalid_definition` with `details.problems`. */
  async #resolve(tx: Transaction<DB>, ctx: TenantContext, def: ReportDefinition): Promise<{ resolved: ResolvedDefinition; sourceTableIds: string[] }> {
    const catalog = await this.#loadByKeys(tx, ctx, def);
    const r = resolveDefinition(def, catalog);
    if (!r.resolved) throw new PlatformError('invalid_definition', 'The report definition has problems.', { problems: r.problems satisfies ReportProblem[] });
    return { resolved: r.resolved, sourceTableIds: r.sourceTableIds };
  }

  async #table(tx: Transaction<DB>, ctx: TenantContext, id: string, withAccess: boolean): Promise<CatalogTable | undefined> {
    let meta: TableMeta;
    try {
      meta = await this.tables.load(tx, id, { workspaceId: ctx.workspaceId });
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'not_found') return undefined;
      throw e;
    }
    if (meta.table.archivedAt) return undefined; // an archived table is gone for reports (unknown_table)
    let canView = true;
    let hidden: string[] = [];
    if (withAccess) {
      const a = this.access.effectiveAccessIn ? await this.access.effectiveAccessIn(tx, ctx.actor, id) : await this.access.effectiveAccess(ctx, id);
      canView = a.actions.includes('view');
      hidden = meta.table.columns.filter((c) => isHiddenLevel(a.columns[c.key])).map((c) => c.key);
    }
    return {
      id: meta.table.id,
      key: meta.table.key,
      canView,
      hidden,
      columns: meta.table.columns.map((c) => ({ id: c.id, key: c.key, type: c.type as ColumnType, linkTableId: c.linkTableId })),
    };
  }

  /** The tables a key-form definition reaches: the source by key, then each join's link target. Unreachable ones are left out. */
  async #loadByKeys(tx: Transaction<DB>, ctx: TenantContext, def: ReportDefinition): Promise<ResolveCatalog> {
    const found: CatalogTable[] = [];
    const row = (
      await sql<{ id: string }>`
        select id from public.data_tables where workspace_id = ${ctx.workspaceId}::uuid and key = ${def.source.table} and archived_at is null`.execute(tx)
    ).rows[0];
    const aliasTable = new Map<string, CatalogTable | undefined>();
    const src = row ? await this.#table(tx, ctx, row.id, true) : undefined;
    aliasTable.set('source', src);
    if (src) found.push(src);
    for (const j of def.joins) {
      if (!('from' in j)) continue;
      const link = aliasTable.get(j.from)?.columns.find((c) => c.key === j.link);
      let target = link?.type === 'link' && link.linkTableId ? found.find((t) => t.id === link.linkTableId) : undefined;
      if (!target && link?.type === 'link' && link.linkTableId) {
        target = await this.#table(tx, ctx, link.linkTableId, true);
        if (target) found.push(target);
      }
      aliasTable.set(j.as, target);
    }
    return catalogOf(found);
  }

  /** The tables a stored definition names (source and join targets). A deleted one is left out; the reverse mapping reports it. */
  async #loadById(tx: Transaction<DB>, ctx: TenantContext, stored: ResolvedDefinition, withAccess: boolean): Promise<ResolveCatalog> {
    const found: CatalogTable[] = [];
    for (const id of new Set([stored.source.tableId, ...stored.joins.map((j) => j.tableId)])) {
      const t = await this.#table(tx, ctx, id, withAccess);
      if (t) found.push(t);
    }
    return catalogOf(found);
  }
}
