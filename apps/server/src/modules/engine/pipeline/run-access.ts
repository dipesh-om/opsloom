import { Injectable } from '@nestjs/common';
import type { ResolvedAccess } from '@wb/types';
import { sql } from 'kysely';
import { predicateSql } from '../../../common/access/predicate';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { AccessService } from '../../access/access.service';
import { archivedAmong, targetTitles } from '../../rows/query/row-reader';
import { TableCatalog } from '../../tables/table-catalog';
import { tableRef } from '../../tables/ddl/physical';
import { lockDropFor, lockHiddenForRows } from '../../rows/row-lock-hidden';
import { selectRowById } from '../row-sql';

/** What run access needs to know about a run. */
export interface RunAccessRef {
  id: string;
  workflowId: string;
  tableId: string | null;
  rowId: string | null;
  startedBy: string | null;
}

/** Put before the title of an archived record in `viewableTitles` (recent-runs, runs/sla). */
export const ARCHIVED_MARK = '(archived) ';
/** The one rule for the marker: an archived record's title is prefixed; no title (hidden or not viewable) stays null, so the marker never shows that a hidden row is archived. */
export function markArchived<T extends string | null>(title: T, archived: boolean): T | string {
  return title !== null && archived ? `${ARCHIVED_MARK}${title}` : title;
}

/** The key of `viewableTitles`: a row id alone can repeat across tables, so the table id is part of it. */
export const titleKey = (tableId: string, rowId: string): string => `${tableId}:${rowId}`;

/** What one `readable` pass resolved, reusable across the batches of one call (a list scans several). */
export class RunAccessCache {
  monitor: boolean | undefined;
  readonly byTable = new Map<string, ResolvedAccess>();
  readonly viewRuns = new Map<string, boolean>();
}

/**
 * Who may read a run (02 Track D Task 7; an unreadable run is `404 not_found` for the caller). `monitor_runs` reads
 * every run. A bound run is readable by whoever can view its row (`t:view` and the view row predicate). A standalone
 * run is readable by the actor who started it, an actor who acted on it (a `run_history` entry), or a holder of
 * `can_view_runs` on the workflow through one of their roles. Workflow, inflow and system actors read every run.
 */
@Injectable()
export class RunAccess {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
  ) {}

  async canRead(ctx: TenantContext, run: RunAccessRef): Promise<boolean> {
    return (await this.readable(ctx, [run])).has(run.id);
  }

  /**
   * Record titles for the bound runs in `runs`, keyed by `titleKey(tableId, rowId)`, under the caller's VIEW access to the run's table:
   * `targetTitles`, the one title rule the rows module uses for link titles (view action, view row scope, title column
   * unless hidden, display id for a blank title). It is the test `readable` applies to a bound run, so a `monitor_runs`
   * holder who cannot view the row gets no title. Table access is shared with the `readable` pass through `cache`.
   */
  async viewableTitles(ctx: TenantContext, runs: { tableId: string | null; rowId: string | null }[], cache: RunAccessCache = new RunAccessCache()): Promise<Map<string, string>> {
    const titles = new Map<string, string>();
    const byTable = new Map<string, string[]>();
    for (const r of runs) if (r.tableId !== null && r.rowId !== null) byTable.set(r.tableId, [...(byTable.get(r.tableId) ?? []), r.rowId]);
    if (byTable.size === 0) return titles;
    for (const tableId of byTable.keys()) if (!cache.byTable.has(tableId)) cache.byTable.set(tableId, await this.access.effectiveAccess(ctx, tableId));
    await this.db.withTenantRead(ctx, async (tx) => {
      for (const [tableId, ids] of byTable) {
        const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
        const found = await targetTitles(tx, { meta, access: cache.byTable.get(tableId) as ResolvedAccess, actor: ctx.actor }, ids);
        // a run is history: an archived record keeps its title, marked (only rows already titled, so nothing new is exposed)
        const archived = await archivedAmong(tx, meta, [...found.keys()]);
        for (const [id, title] of found) titles.set(titleKey(tableId, id), markArchived(title, archived.has(id)));
      }
    });
    return titles;
  }

  /**
   * The column keys of the run's bound row the caller may not see: the columns its access hides, and the ones a `hidden` state lock hides
   * on the row's own state (the rule a row read applies, `lockHiddenForRows`). Run history keeps what a transition wrote, so a reader of
   * the run must not see more of it than of the row. Empty for an unbound run, an exempt actor (manager, engine) or a row that is gone.
   */
  async hiddenColumns(ctx: TenantContext, run: { tableId: string | null; rowId: string | null }): Promise<ReadonlySet<string>> {
    if (run.tableId === null || run.rowId === null) return new Set();
    const access = await this.access.effectiveAccess(ctx, run.tableId);
    if (!lockDropFor(ctx.actor, access)) return new Set();
    return this.db.withTenantRead(ctx, async (tx) => {
      const meta = await this.catalog.load(tx, run.tableId as string, { workspaceId: ctx.workspaceId });
      const rec = (await selectRowById(meta, run.rowId as string).execute(tx)).rows[0] as Record<string, unknown> | undefined;
      const out = new Set<string>(Object.entries(access.columns).filter(([, level]) => level === 'hidden').map(([key]) => key));
      if (rec) for (const k of (await lockHiddenForRows(tx, meta, access, ctx.actor, [rec])).get(String(rec.id)) ?? []) out.add(k);
      return out;
    });
  }

  /**
   * Whether the actor holds the manage grant on EVERY table an id-less run snapshot row could be a row of: the run's own table, the tables its workflow is bound to
   * and (for a bound workflow) the tables its row invokers watch. The row names no table, so a manager of one table must not read a row of another (a manager is exempt
   * from state locks, like an admin). Nothing to attribute (no run table, no binding) grants nothing. A table we cannot resolve grants nothing.
   */
  async managesRunTables(ctx: TenantContext, run: RunAccessRef): Promise<boolean> {
    const tables = new Set<string>(run.tableId === null ? [] : [run.tableId]);
    // one read for the bound table and the tables its row invokers watch (an id-less row costs one transaction here, not two)
    const found = await this.db.withTenantRead(ctx, async (tx) =>
      (
        await sql<{ id: string; bound: boolean }>`
          select table_id as id, true as bound from public.table_workflows where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${run.workflowId}::uuid
          union all
          select distinct table_id as id, false as bound from public.invokers where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${run.workflowId}::uuid and table_id is not null`.execute(tx)
      ).rows);
    for (const b of found) if (b.bound) tables.add(b.id);
    if (tables.size === 0) return false;
    for (const w of found) if (!w.bound) tables.add(w.id);
    for (const t of tables) {
      try {
        if (!(await this.access.effectiveAccess(ctx, t)).canManage) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** The ids among `runs` the caller may read (one pass per table and workflow, not per run). */
  async readable(ctx: TenantContext, runs: RunAccessRef[], cache: RunAccessCache = new RunAccessCache()): Promise<Set<string>> {
    if (runs.length === 0) return new Set();
    if (ctx.actor.kind !== 'user') return new Set(runs.map((r) => r.id));
    cache.monitor ??= await this.db.withTenantRead(ctx, async (tx) => (await sql<{ ok: boolean }>`select private.has_permission(${ctx.workspaceId}::uuid, 'monitor_runs') as ok`.execute(tx)).rows[0]?.ok === true);
    if (cache.monitor) return new Set(runs.map((r) => r.id));

    const bound = runs.filter((r) => r.tableId !== null && r.rowId !== null);
    const standalone = runs.filter((r) => r.tableId === null || r.rowId === null);
    const out = new Set<string>();

    // access is resolved outside the read transaction below (it opens its own)
    const accessByTable = cache.byTable;
    for (const tableId of new Set(bound.map((r) => r.tableId as string))) {
      if (!accessByTable.has(tableId)) accessByTable.set(tableId, await this.access.effectiveAccess(ctx, tableId));
    }
    const viewRuns = cache.viewRuns;
    for (const workflowId of new Set(standalone.map((r) => r.workflowId))) {
      if (!viewRuns.has(workflowId)) viewRuns.set(workflowId, (await this.access.workflowRights(ctx, workflowId)).canViewRuns);
    }

    await this.db.withTenantRead(ctx, async (tx) => {
      const byTable = new Map<string, RunAccessRef[]>();
      for (const r of bound) byTable.set(r.tableId as string, [...(byTable.get(r.tableId as string) ?? []), r]);
      for (const [tableId, list] of byTable) {
        const access = accessByTable.get(tableId) as ResolvedAccess;
        if (!access.actions.includes('view')) continue;
        const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
        const pred = access.rowPredicate.view ?? null;
        const ids = list.map((r) => r.rowId as string);
        const cond = pred ? sql`and (${predicateSql(pred)})` : sql``;
        const { rel, guard } = tableRef(meta);
        const rows = await sql<{ id: string }>`select r.id from ${rel} as r where ${guard} and r.id = any(${ids}::uuid[]) ${cond}`.execute(tx);
        const visible = new Set(rows.rows.map((x) => x.id));
        for (const r of list) if (visible.has(r.rowId as string)) out.add(r.id);
      }

      const userId = ctx.actor.userId;
      const pending = standalone.filter((r) => userId !== null && r.startedBy === userId ? (out.add(r.id), false) : true);
      const acted = new Set<string>();
      if (userId !== null && pending.length > 0) {
        const rows = await sql<{ run_id: string }>`
          select distinct run_id from public.run_history
          where workspace_id = ${ctx.workspaceId}::uuid and run_id = any(${pending.map((r) => r.id)}::uuid[]) and actor_id = ${userId}::uuid`.execute(tx);
        for (const x of rows.rows) acted.add(x.run_id);
      }
      for (const r of pending) if (acted.has(r.id) || viewRuns.get(r.workflowId) === true) out.add(r.id);
    });
    return out;
  }
}
