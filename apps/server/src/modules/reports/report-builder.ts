import { Injectable, Logger } from '@nestjs/common';
import { isUuid, REPORT_LIMITS, type TableMeta } from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { Actor, TenantContext } from '../../common/request-context';
import { AccessService } from '../access/access.service';
import { DbService } from '../../db/db.service';
import type { DB, Reports } from '../../db/schema.generated';
import { isPgError } from '../../db/pg-errors';
import { withRole } from '../tables/ddl/ddl-executor';
import { writeDdlAudit } from '../tables/ddl-audit';
import { TableCatalog } from '../tables/table-catalog';
import { WorkspaceSchemas } from '../tables/workspace-schemas';
import { reportLockKey } from './report-lock';
import { definitionHash, type ResolvedDefinition } from './definition';
import { hiddenColumnsRead } from './report-owner-access';
import { blankingOf } from './report-overrides';
import { nextRefreshAfterBuild } from './report-schedule';
import { ReportCompiler, type CompiledReport } from './compiler/report-compiler';
import { assertSingleStatement, createBuildSql, dropSql, reportObjects, swapSql, type ReportObjects } from './report-sql';

export const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };

/** §7.2 step 1: a planner estimate above this fails the build (and a refresh, Task 26) with `report_too_large`. */
const MAX_REPORT_ROWS: number = REPORT_LIMITS.maxRows;

type ReportRow = Selectable<Reports>;

/** What a build needs, all taken in `prepare` (no transaction is open while it runs). */
export interface BuildInput {
  workspaceId: string;
  reportId: string;
  refreshId: string;
  key: string;
  schema: string;
  /** The stored (id form) draft the SELECT was compiled from; it becomes `live_definition`. */
  definition: ResolvedDefinition;
  compiled: CompiledReport;
  requestId: string;
  requestedBy: string | null;
}

export type BuildResult =
  | { status: 'built'; rows: number; ms: number }
  /** The workspace's report lock is held by another refresh or build: the job retries later. */
  | { status: 'busy' }
  /** The refresh is no longer queued/running (cancelled by a delete, or reaped): nothing was replaced. */
  | { status: 'cancelled' }
  /** The report was deleted before the swap: nothing was created or replaced. */
  | { status: 'deleted' }
  | { status: 'failed'; code: string; message: string };

/** What a refresh needs, all taken in `prepare`. */
export interface RefreshInput {
  workspaceId: string;
  reportId: string;
  key: string;
  schema: string;
  compiled: CompiledReport;
}

export type RefreshResult =
  | { status: 'refreshed'; rows: number; ms: number }
  /** The workspace's report lock is held by another refresh or build: the job retries in 30 s. */
  | { status: 'busy' }
  | { status: 'failed'; code: string; message: string };

export interface ReportBuilderHooks {
  /** Between populate and swap (tests only). */
  beforeSwap?: () => Promise<void>;
}

const tenantOf = (workspaceId: string, requestId: string): TenantContext => ({ workspaceId, actor: SYSTEM_ACTOR, requestId });

/**
 * (Task 23, spec §7.2, §9.2) Compiles a report and builds its objects: create `__n` `WITH NO DATA` (+ indexes) in
 * `withDdl`, populate and analyze on the `ReportPool` under the workspace lock, then swap in one `withDdl` transaction that
 * also re-checks, under the `reports` row lock, that the report is not deleted and the refresh is still active, and writes
 * the live definition and status. Delete is `dropObjects` inside the caller's `withDdl`.
 */
@Injectable()
export class ReportBuilder {
  config: { maxRows: number; refreshTimeoutMs: number } = { maxRows: MAX_REPORT_ROWS, refreshTimeoutMs: REPORT_LIMITS.refreshTimeoutMs };
  hooks: ReportBuilderHooks = {};

  constructor(
    private readonly db: DbService,
    private readonly tables: TableCatalog,
    private readonly access: AccessService,
    private readonly compiler: ReportCompiler,
  ) {}

  /** The SELECT of a stored report, compiled from the tables' current metadata, plus the data schema and the report's hash. */
  async compile(tx: Transaction<DB>, ws: string, row: Pick<ReportRow, 'id' | 'definition' | 'source_table_ids'>, ownerId?: string | null): Promise<{ compiled: CompiledReport; schema: string; definition: ResolvedDefinition; hash: string }> {
    const definition = row.definition as unknown as ResolvedDefinition;
    const ids = [...new Set([...(row.source_table_ids ?? []), definition.source.tableId, ...definition.joins.map((j) => j.tableId)])];
    const metas = new Map<string, TableMeta>();
    for (const id of ids) {
      try {
        metas.set(id, await this.tables.load(tx, id, { workspaceId: ws }));
      } catch (e) {
        if (e instanceof PlatformError && e.code === 'not_found') {
          throw new PlatformError('invalid_definition', 'A table this report reads no longer exists.', { problems: [{ path: 'source', code: 'unknown_table', message: 'A table this report reads no longer exists.' }] });
        }
        throw e;
      }
    }
    if (ownerId) await this.assertOwnerAccess(tx, ws, ownerId, definition, metas);
    const schema = await WorkspaceSchemas.of(tx, ws);
    // a report with hidden-measure overrides is built with its distinct-subject count and blank flag (k_min design note §3.1)
    const blanking = await blankingOf(tx, ws, row.id);
    return { compiled: this.compiler.compile(definition, metas, { id: ws, schema }, blanking), schema, definition, hash: definitionHash(definition) };
  }

  /**
   * (#141 review follow-up 1) Every build and refresh re-checks the report OWNER's current access: they must still `view` each
   * table the report reads and no column it reads may be hidden to them, else a scheduled refresh would keep baking in a column
   * the author lost. A suspended or removed owner has no roles, so no `view`. A null owner (system-made report) is not checked.
   */
  async assertOwnerAccess(tx: Transaction<DB>, ws: string, ownerId: string, def: ResolvedDefinition, metas: ReadonlyMap<string, TableMeta>): Promise<void> {
    const actor = await this.access.actorForUserIn(tx, ws, ownerId);
    const levelsByTable = new Map<string, Readonly<Record<string, string>>>();
    for (const [tableId, meta] of metas) {
      const a = await this.access.effectiveAccessIn(tx, actor, tableId);
      if (!a.actions.includes('view')) {
        throw new PlatformError('forbidden', `The report's owner can no longer view the table "${meta.table.name}".`, { tableId });
      }
      levelsByTable.set(tableId, a.columns);
    }
    const keyOf = (tableId: string, columnId: string): string | undefined => metas.get(tableId)?.table.columns.find((c) => c.id === columnId)?.key;
    const hit = hiddenColumnsRead(def, levelsByTable, keyOf).map((h) => `${h.tableId}.${h.column}`);
    if (hit.length > 0) {
      throw new PlatformError('forbidden', `The report's owner can no longer read: ${hit.join(', ')}.`, { columns: hit });
    }
  }

  /** §7.2 step 1: `EXPLAIN (FORMAT JSON)` in a report session; an estimate above the limit is 422 `report_too_large`. */
  async assertSize(ws: string, select: string, opts?: { acquireTimeoutMs?: number }): Promise<number> {
    assertSingleStatement(select); // the text is sent after `explain`, like it is after `create materialized view … as`
    const rows = await this.db.withReportSession(ws, (s) => s.query<{ 'QUERY PLAN': unknown }>(`explain (format json) ${select}`), opts);
    const plan = rows[0]?.['QUERY PLAN'];
    const parsed = typeof plan === 'string' ? (JSON.parse(plan) as unknown) : plan;
    const estimate = Number((parsed as { Plan?: Record<string, unknown> }[] | undefined)?.[0]?.Plan?.['Plan Rows']);
    if (!Number.isFinite(estimate)) throw new PlatformError('internal', 'EXPLAIN returned no row estimate');
    if (estimate > this.config.maxRows) {
      throw new PlatformError('report_too_large', `The report would hold about ${Math.round(estimate)} rows; the limit is ${this.config.maxRows}.`, { estimate: Math.round(estimate), limit: this.config.maxRows });
    }
    return estimate;
  }

  /** Steps 1-5. Never throws for a failed build: the outcome is the result (the job records it in `finish`). */
  async build(i: BuildInput, signal?: AbortSignal): Promise<BuildResult> {
    const started = Date.now();
    const o = reportObjects(i.schema, i.key);
    const dims = i.compiled.dimensionColumns;
    const ctx = tenantOf(i.workspaceId, i.requestId);
    let created = false;
    try {
      signal?.throwIfAborted();
      await this.assertSize(i.workspaceId, i.compiled.selectSql);
      signal?.throwIfAborted();
      await this.db.withDdl(ctx, reportLockKey(i.reportId), async (tx) => {
        for (const stmt of createBuildSql(o, i.compiled.selectSql, dims)) await sql.raw(stmt).execute(tx);
      });
      created = true;
      signal?.throwIfAborted();
      const populated = await this.db.tryReportWorkspaceLock(i.workspaceId, (run) =>
        run(async (s) => {
          await s.query(`refresh materialized view ${o.next}`);
          await s.query(`analyze ${o.next}`);
          return Number((await s.query<{ n: string }>(`select count(*) as n from ${o.next}`))[0]?.n ?? 0);
        }),
      );
      if (!populated.acquired) {
        await this.#dropBuildTime(ctx, i.reportId, o).catch(() => undefined); // an idle retry must not leave an empty view behind
        created = false;
        return { status: 'busy' };
      }
      signal?.throwIfAborted();
      const rows = populated.value;
      if (this.hooks.beforeSwap) await this.hooks.beforeSwap();
      const swapped = await this.#swap(i, o, rows, Date.now() - started);
      if (swapped !== 'built') created = false; // #swap already dropped the build-time objects
      return swapped === 'built' ? { status: 'built', rows, ms: Date.now() - started } : { status: swapped };
    } catch (e) {
      if (created) await this.#dropBuildTime(ctx, i.reportId, o).catch(() => undefined);
      return failure(e);
    }
  }

  /**
   * (Task 26, §7.5 steps 3-5) The size check, then `refresh materialized view concurrently` and `analyze` in one report session
   * under the workspace lock (a view without dimensions has no unique index, so it takes the plain refresh). The session's
   * statement_timeout is `config.refreshTimeoutMs`; a failure rolls back, so the last good data stays. Never throws: the outcome is the result.
   */
  async refresh(i: RefreshInput, signal?: AbortSignal): Promise<RefreshResult> {
    const started = Date.now();
    const o = reportObjects(i.schema, i.key);
    const concurrently = i.compiled.dimensionColumns.length > 0 ? 'concurrently ' : '';
    try {
      signal?.throwIfAborted();
      await this.assertSize(i.workspaceId, i.compiled.selectSql);
      signal?.throwIfAborted();
      const timeout = Math.max(1, Math.floor(this.config.refreshTimeoutMs));
      const done = await this.db.tryReportWorkspaceLock(i.workspaceId, (run) =>
        run(async (s) => {
          await s.query(`set local statement_timeout = ${timeout}`);
          await s.query(`refresh materialized view ${concurrently}${o.mv}`);
          await s.query(`analyze ${o.mv}`);
          return Number((await s.query<{ n: string }>(`select greatest(reltuples, 0)::bigint as n from pg_class where oid = '${o.mv}'::regclass`))[0]?.n ?? 0);
        }),
      );
      if (!done.acquired) return { status: 'busy' };
      return { status: 'refreshed', rows: done.value, ms: Date.now() - started };
    } catch (e) {
      return failure(e, 'refresh');
    }
  }

  /**
   * (Task 26, §7.5) Makes sure each table has its statement-level `wb_report_changed` trigger (created if missing, shared by every report
   * that reads the table). Runs in a `withDdl` transaction; a `create trigger` waits only if a writer holds a conflicting lock (3 s, then retried).
   */
  async ensureChangeTriggers(tx: Transaction<DB>, ws: string, tableIds: readonly string[]): Promise<void> {
    if (!isUuid(ws)) throw new Error('ensureChangeTriggers: workspace id is not a uuid'); // it goes into the create-trigger literal below
    for (const id of [...new Set(tableIds)].sort()) { // sorted: two builds taking several table locks cannot deadlock
      if (!isUuid(id)) continue;
      await this.#triggerLock(tx, id);
      const rel = await this.#physical(tx, ws, id);
      if (!rel) continue;
      const have = await sql<{ n: number }>`select count(*)::int as n from pg_trigger where tgrelid = ${rel}::regclass and tgname = 'wb_report_changed' and not tgisinternal`.execute(tx);
      if (have.rows[0].n > 0) continue;
      await sql
        .raw(`create trigger wb_report_changed after insert or update or delete on ${rel} for each statement execute function private.report_source_changed_trg('${ws.toLowerCase()}', '${id.toLowerCase()}')`)
        .execute(tx);
    }
  }

  /** Drops the trigger of every table in `tableIds` that no live (built, not deleted) report reads any more. Same transaction rules as `ensureChangeTriggers`. */
  async dropUnusedChangeTriggers(tx: Transaction<DB>, ws: string, tableIds: readonly string[]): Promise<void> {
    for (const id of [...new Set(tableIds)].sort()) { // sorted: two builds taking several table locks cannot deadlock
      if (!isUuid(id)) continue;
      await this.#triggerLock(tx, id); // before the count: a build that commits meanwhile is seen, or waits for this drop
      const used = await withRole(tx, 'wb_app', async () =>
        (
          await sql<{ n: number }>`
            select count(*)::int as n from public.reports r
             where r.workspace_id = ${ws}::uuid and r.deleted_at is null and r.live_definition is not null
               and (r.live_definition #>> '{source,tableId}' = ${id.toLowerCase()}
                    or exists (select 1 from jsonb_array_elements(coalesce(r.live_definition -> 'joins', '[]'::jsonb)) j where j ->> 'tableId' = ${id.toLowerCase()}))`.execute(tx)
        ).rows[0].n,
      );
      if (used > 0) continue;
      const rel = await this.#physical(tx, ws, id);
      if (rel) await sql.raw(`drop trigger if exists wb_report_changed on ${rel}`).execute(tx);
    }
  }

  /**
   * Serializes the create and the drop of one table's shared trigger across transactions (A's delete dropping it while B's build
   * commits). The lock is held to the end of the `withDdl` transaction, and is taken before the pg_trigger / live-report check.
   */
  async #triggerLock(tx: Transaction<DB>, tableId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtext(${'wb_report_trg:' + tableId.toLowerCase()}))`.execute(tx);
  }

  /** The quoted `schema.table` of a live table, or null when it is gone (its triggers went with it). */
  async #physical(tx: Transaction<DB>, ws: string, tableId: string): Promise<string | null> {
    try {
      const m = await withRole(tx, 'wb_app', () => this.tables.load(tx, tableId, { workspaceId: ws }));
      return `"${m.schema}"."${m.physicalName}"`;
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'not_found') return null;
      throw e;
    }
  }

  /**
   * Step 4 and 5 in one `withDdl` transaction. The `reports` row is locked first (the order `dropObjects` also takes), so a
   * delete that committed leaves nothing to swap into and one that is waiting waits for this commit.
   */
  async #swap(i: BuildInput, o: ReportObjects, rows: number, ms: number): Promise<'built' | 'deleted' | 'cancelled'> {
    const ctx = tenantOf(i.workspaceId, i.requestId);
    return this.db.withDdl(ctx, reportLockKey(i.reportId), async (tx) => {
      let oldLive: ResolvedDefinition | null = null;
      const state = await withRole(tx, 'wb_app', async () => {
        const rep = (
          await sql<{ deleted_at: Date | null; live_definition: ResolvedDefinition | null }>`
            select deleted_at, live_definition from public.reports where workspace_id = ${i.workspaceId}::uuid and id = ${i.reportId}::uuid for update`.execute(tx)
        ).rows[0];
        if (!rep || rep.deleted_at !== null) return 'deleted' as const;
        oldLive = rep.live_definition;
        const f = (
          await sql<{ status: string }>`
            select status from public.report_refreshes where workspace_id = ${i.workspaceId}::uuid and id = ${i.refreshId}::uuid for update`.execute(tx)
        ).rows[0];
        return f && (f.status === 'queued' || f.status === 'running') ? ('ok' as const) : ('cancelled' as const);
      });
      if (state !== 'ok') {
        await sql.raw(`drop materialized view if exists ${o.next}`).execute(tx);
        return state;
      }
      // (Task 28) the build ran without the table's lock: a column deleted since the definition was compiled is not published
      const gone = await withRole(tx, 'wb_app', async () =>
        (
          await sql<{ n: number }>`
            select count(*)::int n from public.data_columns
             where workspace_id = ${i.workspaceId}::uuid and deleted_at is not null
               and id = any(${[...new Set(JSON.stringify(i.definition).match(UUID_RE) ?? [])]}::uuid[])`.execute(tx)
        ).rows[0]!.n,
      );
      if (gone > 0) {
        // the throw rolls this transaction back; `build`'s catch drops the build-time view
        throw new PlatformError('invalid_definition', 'A column the report reads was deleted while it was building.');
      }
      for (const stmt of swapSql(o, i.workspaceId, i.compiled.dimensionColumns)) await sql.raw(stmt).execute(tx);
      const hash = definitionHash(i.definition);
      await withRole(tx, 'wb_app', async () => {
        // a schedule set while this build ran stored no next run (the report was not `ready`): keep the one held, else work it out from the cron
        const held = (
          await sql<{ schedule_cron: string | null; next_refresh_at: Date | null }>`
            select schedule_cron, next_refresh_at from public.reports where workspace_id = ${i.workspaceId}::uuid and id = ${i.reportId}::uuid`.execute(tx)
        ).rows[0];
        const next = nextRefreshAfterBuild(held?.schedule_cron ?? null, held?.next_refresh_at ?? null, new Date());
        await sql`
          update public.reports
             set live_definition = ${JSON.stringify(i.definition)}::jsonb, live_hash = ${hash}, status = 'ready',
                 last_refresh_at = now(), last_refresh_rows = ${rows}, last_refresh_ms = ${ms}, failures_in_row = 0, dirty_since = null,
                 next_refresh_at = ${next ? next.toISOString() : null}::timestamptz,
                 built_blank = ${i.compiled.blanked ? JSON.stringify(i.compiled.blanked) : null}::jsonb
           where workspace_id = ${i.workspaceId}::uuid and id = ${i.reportId}::uuid`.execute(tx);
        await sql`
          update public.report_refreshes set status = 'succeeded', finished_at = now(), rows = ${rows}, ms = ${ms}, error = null
           where workspace_id = ${i.workspaceId}::uuid and id = ${i.refreshId}::uuid and status in ('queued', 'running')`.execute(tx);
      });
      const read = tablesOf(i.definition);
      await this.ensureChangeTriggers(tx, i.workspaceId, read);
      if (oldLive) await this.dropUnusedChangeTriggers(tx, i.workspaceId, tablesOf(oldLive).filter((t) => !read.includes(t)));
      await writeDdlAudit(tx, ctx, { action: 'report.build', targetType: 'report', targetId: i.reportId, data: { key: i.key, rows, ms, hash, requestedBy: i.requestedBy } });
      return 'built' as const;
    });
  }

  async #dropBuildTime(ctx: TenantContext, reportId: string, o: ReportObjects): Promise<void> {
    await this.db.withDdl(ctx, reportLockKey(reportId), async (tx) => {
      await sql.raw(`drop materialized view if exists ${o.next}`).execute(tx);
    });
  }

  /**
   * Delete step 1 (§7.2): drops `__v`, `r_<key>` and the build-time view and indexes. The caller runs this in its `withDdl`
   * transaction, holding the `reports` row lock and BEFORE it sets `deleted_at`.
   */
  async dropObjects(tx: Transaction<DB>, ws: string, key: string): Promise<void> {
    // wb_ddl has no grant on public.workspaces: the name lookup runs as wb_app, like the other reads in a withDdl transaction here
    const o = reportObjects(await withRole(tx, 'wb_app', () => WorkspaceSchemas.of(tx, ws)), key);
    for (const stmt of dropSql(o)) await sql.raw(stmt).execute(tx);
  }
}

/** Every table a definition reads: its source and its joins. */
export const tablesOf = (d: ResolvedDefinition): string[] => [...new Set([d.source.tableId, ...d.joins.map((j) => j.tableId)])];

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const logger = new Logger('ReportBuilder');

/**
 * A failed build as `{code, message}` for `report_refreshes.error`. Messages are fixed per SQLSTATE class, never the database's
 * text (which can quote row values: a unique violation shows the key, a cast error the value); the detail goes to the log only.
 */
function failure(e: unknown, what: 'build' | 'refresh' = 'build'): { status: 'failed'; code: string; message: string } {
  if (e instanceof PlatformError) return { status: 'failed', code: e.code, message: e.message.slice(0, 500) };
  if (e instanceof Error && e.name === 'AbortError') return { status: 'failed', code: `${what}_timeout`, message: `The ${what} ran past its time limit.` };
  const state = isPgError(e) ? String(e.code) : null;
  logger.warn(`report ${what} failed${state ? ` (${state})` : ''}${isPgError(e) && e.constraint ? ` constraint ${String(e.constraint)}` : ''}`);
  if (state === '57014') return { status: 'failed', code: 'statement_timeout', message: `The report took too long to ${what === 'build' ? 'build' : 'refresh'}.` };
  if (state === '55P03') return { status: 'failed', code: 'ddl_lock_timeout', message: 'A lock was not available; try again.' };
  const fixed = (message: string): { status: 'failed'; code: string; message: string } => ({ status: 'failed', code: `${what}_failed`, message: message.replace('built', what === 'build' ? 'built' : 'refreshed').replace('building', what === 'build' ? 'building' : 'refreshing') });
  if (state?.startsWith('23')) return fixed('The dimension columns do not identify each row of the report uniquely.');
  if (state?.startsWith('22')) return fixed('A value could not be processed by the report query.');
  if (state?.startsWith('42')) return fixed('The report query is not valid.');
  if (state?.startsWith('53')) return fixed('The database ran out of resources while building the report.');
  return fixed('The report could not be built.');
}
