import { Injectable, Logger } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  isUuid,
  type AvailableTransitionDTO,
  type MyTasksQuery,
  type Page,
  type RecentRunDTO,
  type RecentRunsQuery,
  type ResolvedAccess,
  type SortSpec,
  type TaskCountDTO,
  type TaskDTO,
} from '@wb/types';
import { sql, type RawBuilder } from 'kysely';
import { isHidden } from '../../../common/access/column-levels';
import { hiddenReadKeys, lockHiddenForRows } from '../../rows/row-lock-hidden';
import { predicateSql } from '../../../common/access/predicate';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { AccessService } from '../../access/access.service';
import { displayId } from '../../rows/row-mapper';
import { archivedAmong } from '../../rows/query/row-reader';
import { TableCatalog } from '../../tables/table-catalog';
import { AvailableBatch } from './available-batch';
import { AvailableMemo } from './available-memo';
import { mapLimit } from './map-limit';
import { PipelineService } from './pipeline.service';
import { RunAccess, RunAccessCache, markArchived, titleKey } from './run-access';
import { FROM, ISO_US_RE, SUMMARY, type SummaryRow, toSummary } from './runs.service';
import { tableRef } from '../../tables/ddl/physical';

const SORT: SortSpec = { column: 'updated_at', dir: 'desc' };
const DEFAULT_LIMIT = 50;
const MAX_SCAN_ROUNDS = 10;

/**
 * Per-request load caps, independent of `limit`: `maxCandidates` bounds how many candidate runs one request checks
 * (each costs a run load plus access checks). When it is hit the response carries the early `nextCursor` (the last
 * scanned candidate) and possibly a short or empty page; the client keeps paging. Exported (mutable) for tests only.
 */
export const scanLimits = { maxCandidates: 300 };

/**
 * Caps of `GET .../my-tasks/count` (wb#1016), which runs the list's own scan to the end instead of one page. Exported (mutable) for tests only.
 * `maxTasks`: stop counting at 1,000 tasks and say `capped`; a badge never needs more than "1,000+", and the cost of an exact count above it
 * only grows. `maxCandidates`: stop after checking 2,000 candidate runs even when few are tasks (a reader who can see many runs but holds few
 * of them); the cost grows with the candidates checked, not with the tasks found. Measured on a stack (wb#1016 review): about 3.2 ms per candidate,
 * so 5,000 took about 16 s (five at once held five of 30 pool connections for about 24 s) and 2,000 takes about 6 s, the longest a background count
 * may take. Hitting either gives `capped: true`, so the total reads "or more" (a reader with exactly 1,000 tasks also reads capped: "1,000 or more").
 * `maxMs`: no new batch (`batch` candidates) starts after 8 s, so the slow first counts after a bulk load (15 to 24 s until Postgres refreshes its
 * statistics) end early and say `capped` too; the first batch is always counted.
 */
export const countLimits = { maxTasks: 1000, maxCandidates: 2000, maxMs: 8000, batch: 250 };

/**
 * How many checks run at the same time on the FALLBACK path (a failed batch checks its runs one by one; results keep the batch order).
 * Pool budget: the normal path is `AvailableBatch`: one primary transaction per scan batch, so one list request holds ONE main-pool
 * connection at a time while it checks (the table's access is resolved inside that transaction, `effectiveAccessIn`, never through a
 * second connection) and runs a fixed number of queries per batch (runs, graph and transitions per version, catalog + access + rows per
 * table, plus assignees and four-eyes only when a candidate transition has them) instead of about 3 transactions per candidate.
 * On the fallback each check holds one connection at a time (short transactions one after another; the table's access is a request-cache
 * hit), so at most 4 of `DB_POOL_MAX` (default 30). Measured before the batch, on 55k running runs: peak 4 busy connections for one
 * request, 14 for five at once; 1 / 2 / 4 at a time: 2.3 / 1.1 / 0.7 s for the owner's 200-row badge request.
 */
export const AVAILABLE_CONCURRENCY = 4;

type Cursor = { at: string; id: string };

function decodeBefore(before: string): Cursor {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !ISO_US_RE.test(c.value) || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { at: c.value, id: c.id };
}

/** A run is a task when at least one of its available transitions is not optional (wb#995); an optional one is offered but never asks for action. */
export function makesTask(transitions: readonly { optional: boolean }[]): boolean {
  return transitions.some((t) => !t.optional);
}

function assertUuids(q: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(q)) if (v !== undefined && !isUuid(v)) throw new PlatformError('bad_request', `${k} must be a uuid`);
}

/**
 * My tasks and Recent runs (Track D Task 18). Paging is by `updated_at`: a run that changes (moves on) while a client
 * walks the pages can be skipped or seen twice, because its position in the ordering moves; this is accepted for a
 * live activity feed. Both scan candidate runs newest-activity first in keyset batches
 * (`updated_at desc, id desc`), filter each batch through `RunAccess` (an unreadable run never appears, and its existence
 * is never hinted at) and, where actionability matters, ask the very code behind `available-transitions`
 * (`PipelineService.available`: `mayFire('user')` then `AccessService.transitionAccess`) which transitions the caller may fire.
 */
@Injectable()
export class TasksService {
  private readonly log = new Logger(TasksService.name);

  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
    private readonly runAccess: RunAccess,
    private readonly pipeline: PipelineService,
    private readonly batch: AvailableBatch,
    private readonly catalog: TableCatalog,
  ) {}

  /**
   * Running runs from which the caller passes stage 1 for at least one transition. SQL prefilter (for speed only;
   * `available` is what enforces): the current state has an outgoing transition that is neither automatic nor
   * system_only and (for a non-owner user) whose `allowed_roles` overlaps the actor's roles (an empty `allowed_roles`
   * means owner only, never anyone); a bound run must also be on a row editable under the caller's `edit` predicate.
   * Then `available` per candidate (conditions, assignee and four-eyes need the row and history).
   */
  async myTasks(ctx: TenantContext, q: MyTasksQuery): Promise<Page<TaskDTO>> {
    assertUuids({ module: q.module, table: q.table, workflow: q.workflow });
    return this.scan<TaskDTO>(ctx, q.before, q.limit ?? DEFAULT_LIMIT, this.#myTasksScan(ctx, q));
  }

  /**
   * How many tasks the caller has, in total and per table (wb#1016): the very scan and `accept` path of `myTasks` (`#myTasksScan`), run past
   * one page, newest first, until the candidates run out or `countLimits` stops it (`capped`). A task is counted exactly when the list
   * would show it; there is no second copy of the access rule. Counts only: the items the accept step builds are dropped as each batch is counted.
   */
  async countTasks(ctx: TenantContext): Promise<TaskCountDTO> {
    const o = this.#myTasksScan(ctx, {}, false);
    const started = Date.now();
    const byTable: Record<string, number> = {};
    let total = 0;
    let checked = 0;
    let capped = false;
    let cursor: Cursor | null = null;
    while (total < countLimits.maxTasks) {
      const take = Math.min(countLimits.batch, countLimits.maxCandidates - checked);
      if (take <= 0 || (checked > 0 && Date.now() - started >= countLimits.maxMs)) {
        capped = true;
        break;
      }
      const batch: CandidateRow[] = await this.#candidates(ctx, o, false, cursor, take);
      if (batch.length === 0) break;
      checked += batch.length;
      for (const { run } of await o.accept(batch)) {
        if (total >= countLimits.maxTasks) break;
        total++;
        if (run.tableId) byTable[run.tableId] = (byTable[run.tableId] ?? 0) + 1;
      }
      const last = batch[batch.length - 1];
      cursor = { at: last.updatedAt, id: last.id };
      if (batch.length < take) break;
    }
    if (total >= countLimits.maxTasks) capped = true;
    return { total, byTable, capped };
  }

  /** The My tasks scan: the SQL prefilter and the accept step (editable row, readable run, available transitions, `makesTask`), with per-request caches. `withTitles` false (the count) reads no record titles. */
  #myTasksScan(ctx: TenantContext, q: Pick<MyTasksQuery, 'module' | 'table' | 'workflow'>, withTitles = true): ScanSpec<TaskDTO> {
    const cache = new RunAccessCache();
    const editCache = new Map<string, ResolvedAccess>();
    const titles = new Map<string, string | null>();
    const memo = new AvailableMemo();
    return {
      where: () => {
        const w = [sql`r.status = 'running'`, this.#actionable(ctx, true)];
        if (q.workflow) w.push(sql`r.workflow_id = ${q.workflow.toLowerCase()}::uuid`);
        if (q.table) w.push(sql`r.table_id = ${q.table.toLowerCase()}::uuid`);
        if (q.module) w.push(sql`exists (select 1 from public.data_tables dt where dt.workspace_id = r.workspace_id and dt.id = r.table_id and dt.module_id = ${q.module.toLowerCase()}::uuid)`);
        return w;
      },
      accept: async (batch) => {
        const editable = await this.#editableRows(ctx, batch, editCache, withTitles ? titles : null);
        const visible = batch.filter((r) => (r.tableId === null || r.rowId === null ? true : editable.has(r.id)));
        const readable = await this.runAccess.readable(ctx, visible.map((r) => ({ id: r.id, workflowId: r.workflowId, tableId: r.tableId, rowId: r.rowId, startedBy: r.startedBy })), cache);
        const out: { run: SummaryRow; item: TaskDTO }[] = [];
        const shown = visible.filter((r) => readable.has(r.id));
        const available = await this.availableMany(ctx, shown.map((r) => r.id), memo); // readability was just batch-checked above
        for (const [i, r] of shown.entries()) {
          const transitions = available[i] ?? [];
          if (!makesTask(transitions)) continue; // none available, or only optional ones: offered on the record, but not a task
          out.push({ run: r, item: { run: toSummary((({ acted: _acted, ...rest }) => rest)(r)), row: r.rowId === null ? null : { id: r.rowId, title: titles.get(titleKey(r.tableId as string, r.rowId)) ?? null }, transitions } });
        }
        return out;
      },
    };
  }

  /**
   * Runs the caller started, acted on (`run_history.actor_id`) or can act on, bound and standalone, newest activity
   * first, only readable ones (`RunAccess`). The "can act on" leg uses the same prefilter and `available` check as My tasks, optional transitions left out (wb#995).
   */
  async recentRuns(ctx: TenantContext, q: RecentRunsQuery): Promise<Page<RecentRunDTO>> {
    assertUuids({ workflow: q.workflow, table: q.table });
    const limit = q.limit ?? DEFAULT_LIMIT;
    const cache = new RunAccessCache();
    const userId = ctx.actor.userId;
    const memo = new AvailableMemo();
    return this.scan<RecentRunDTO>(ctx, q.before, limit, {
      withActed: true,
      where: () => {
        const w: RawBuilder<unknown>[] = [];
        if (q.status) w.push(sql`r.status = ${q.status}`);
        if (q.workflow) w.push(sql`r.workflow_id = ${q.workflow.toLowerCase()}::uuid`);
        if (q.table) w.push(sql`r.table_id = ${q.table.toLowerCase()}::uuid`);
        const mine: RawBuilder<unknown>[] = [sql`(r.status = 'running' and ${this.#actionable(ctx, true)})`];
        if (userId !== null) {
          mine.push(sql`r.started_by = ${userId}::uuid`);
          mine.push(sql`exists (select 1 from public.run_history h where h.workspace_id = r.workspace_id and h.run_id = r.id and h.actor_id = ${userId}::uuid)`);
        }
        w.push(sql`(${sql.join(mine, sql` or `)})`);
        return w;
      },
      accept: async (batch) => {
        const readable = await this.runAccess.readable(ctx, batch.map((r) => ({ id: r.id, workflowId: r.workflowId, tableId: r.tableId, rowId: r.rowId, startedBy: r.startedBy })), cache);
        const out: { run: SummaryRow; item: RecentRunDTO }[] = [];
        // started-by and acted flags come with the scan; only a run matched purely by the "can act on" leg needs `available`
        const asked = batch.filter((r) => readable.has(r.id) && !(userId !== null && r.startedBy === userId) && !r.acted && r.status === 'running');
        const available = new Map(await this.availableMany(ctx, asked.map((r) => r.id), memo).then((rows) => asked.map((r, i) => [r.id, rows[i] ?? []] as const)));
        const keep = batch.map((r) => readable.has(r.id) && ((userId !== null && r.startedBy === userId) || r.acted || (r.status === 'running' && makesTask(available.get(r.id) ?? []))));
        const accepted = batch.filter((_, i) => keep[i]);
        const titles = await this.runAccess.viewableTitles(ctx, accepted, cache);
        for (const r of accepted) {
          const { acted: _acted, ...run } = r;
          out.push({ run, item: { ...toSummary(run), recordTitle: r.rowId === null ? null : (titles.get(titleKey(r.tableId as string, r.rowId)) ?? null) } });
        }
        return out;
      },
    });
  }

  /** The keyset scan shared by both endpoints: batches of candidates, filtered by `accept`, until the page is full. */
  private async scan<T>(
    ctx: TenantContext,
    before: string | undefined,
    limit: number,
    o: ScanSpec<T>,
  ): Promise<Page<T>> {
    let cursor = before ? decodeBefore(before) : null;
    const out: { run: SummaryRow; item: T }[] = [];
    const size = Math.max(limit * 2, 20);
    let more = false;
    let checked = 0;
    for (let round = 0; round < MAX_SCAN_ROUNDS && out.length <= limit && checked < scanLimits.maxCandidates; round++) {
      const take = Math.min(size, scanLimits.maxCandidates - checked);
      const batch: CandidateRow[] = await this.#candidates(ctx, o, o.withActed === true, cursor, take);
      if (batch.length === 0) {
        more = false;
        break;
      }
      checked += batch.length;
      out.push(...(await o.accept(batch)));
      const last = batch[batch.length - 1];
      cursor = { at: last.updatedAt, id: last.id };
      more = batch.length >= take;
      if (!more) break;
    }
    const page = out.slice(0, limit);
    const tail = page[page.length - 1];
    if (out.length > limit && tail) return { items: page.map((p) => p.item), nextCursor: encodeCursor({ value: tail.run.updatedAt, id: tail.run.id, sort: SORT }) };
    // scan budget (rounds or candidates) spent with candidates left: continue from where the scan stopped
    return { items: page.map((p) => p.item), nextCursor: more && cursor ? encodeCursor({ value: cursor.at, id: cursor.id, sort: SORT }) : null };
  }

  /** One keyset batch of candidate runs (`updated_at desc, id desc`) after `cursor`: the query both the list and the count run. */
  async #candidates<T>(ctx: TenantContext, o: ScanSpec<T>, withActed: boolean, cursor: Cursor | null, take: number): Promise<CandidateRow[]> {
    const userId = ctx.actor.userId;
    const actedSql =
      withActed && userId !== null
        ? sql`exists (select 1 from public.run_history h where h.workspace_id = r.workspace_id and h.run_id = r.id and h.actor_id = ${userId}::uuid)`
        : sql`false`;
    return this.db.withTenantRead(ctx, async (tx) => {
      const where = [sql`r.workspace_id = ${ctx.workspaceId}::uuid`, ...o.where()];
      if (cursor) where.push(sql`(r.updated_at, r.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
      const r = await sql<CandidateRow>`
        select ${SUMMARY}, ${actedSql} as acted from ${FROM} where ${sql.join(where, sql` and `)}
        order by r.updated_at desc, r.id desc limit ${take}`.execute(tx);
      return r.rows;
    });
  }

  /** The SQL prefilter for "has a transition the caller might fire": a speed-up only, a superset of what `available` then decides. */
  #actionable(ctx: TenantContext, skipOptional = false): RawBuilder<unknown> {
    const roles = ctx.actor.roles;
    // owners and non-user actors bypass `allowed_roles` in `transitionAccess`, so they are not narrowed by it; anyone else
    // needs an overlap (an empty `allowed_roles` matches nobody but the owner)
    // my tasks leaves out optional transitions (wb#995): a necessary condition for `makesTask`, so it only narrows the scan
    const taskOnly = skipOptional ? sql`and not t.optional` : sql``;
    const rolesOk = ctx.actor.kind !== 'user' || roles.includes('owner') ? sql`true` : sql`t.allowed_roles && ${roles}::text[]`;
    // The same test as `exists (...)`, written as a scalar subquery on purpose: Postgres estimates an `exists` semi-join here at a
    // handful of rows, so it read every running run (each paying the per-row `is_member` RLS check) and sorted them; with a scalar
    // subquery it walks the `updated_at` index and stops after `limit` matches (about 1.1 s -> 90 ms per batch on 55k running runs).
    return sql`coalesce((
      select true from public.transitions t
      where t.workspace_id = r.workspace_id and t.version_id = r.version_id
        and (t.from_state_id is null or t.from_state_id = r.current_state_id)
        and not t.is_automatic and not t.system_only ${taskOnly} and ${rolesOk}
      limit 1), false)`;
  }

  /**
   * The available transitions of runs already batch-checked readable, in order: one `AvailableBatch` call (one primary transaction, a fixed
   * number of queries). A run that went away or whose check failed (a malformed condition) is dropped (`[]`) and logged by the batch; one bad
   * run never fails the list.
   *
   * If the batch itself fails (a query, not a run), the checks of THIS batch fall back to the per-run path (`PipelineService.available`, as
   * before the batch existed), with an ERROR log (a persistent fallback must be noticed). Why a fallback and not a failed request: the per-run path is the reference answer and still
   * correct, so a fault in the batched queries costs speed, not tasks; and why not an empty page: that would read as "you have no tasks".
   * If the database is down the fallback fails the same way the scan query does, so an outage is still an error, never an empty list.
   */
  async availableMany(ctx: TenantContext, runIds: string[], memo: AvailableMemo): Promise<AvailableTransitionDTO[][]> {
    if (runIds.length === 0) return [];
    try {
      return (await this.batch.many(ctx, runIds, memo)).map((a) => a ?? []);
    } catch (err) {
      this.log.error(`batched available-transitions failed for ${runIds.length} runs, checking them one by one: ${err instanceof Error ? err.message : String(err)}`);
      return mapLimit(runIds, AVAILABLE_CONCURRENCY, (id) => this.#available(ctx, id, memo));
    }
  }

  /**
   * `available` for one run already batch-checked readable (`knownReadable` skips the per-run re-check): the fallback of `#availableMany`.
   * A `not_found` (the run or its row went away or turned unreadable since the scan) drops the run; any other error is logged and drops that run too.
   */
  async #available(ctx: TenantContext, runId: string, memo: AvailableMemo): Promise<AvailableTransitionDTO[]> {
    try {
      return await this.pipeline.available(ctx, runId, { knownReadable: true, memo });
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'not_found') return [];
      this.log.warn(`skipping run ${runId}: available-transitions failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /**
   * The bound runs among `batch` whose row the caller may edit (`edit` action and `rowPredicate.edit`), one query per
   * table; `titles` (keyed by `titleKey`) collects each visible row's LinkRef title (title column unless hidden, else the display id); null reads none.
   */
  async #editableRows(ctx: TenantContext, batch: CandidateRow[], accessByTable: Map<string, ResolvedAccess>, titles: Map<string, string | null> | null): Promise<Set<string>> {
    const out = new Set<string>();
    const byTable = new Map<string, CandidateRow[]>();
    for (const r of batch) if (r.tableId !== null && r.rowId !== null) byTable.set(r.tableId, [...(byTable.get(r.tableId) ?? []), r]);
    for (const tableId of byTable.keys()) if (!accessByTable.has(tableId)) accessByTable.set(tableId, await this.access.effectiveAccess(ctx, tableId));
    if (byTable.size === 0) return out;
    await this.db.withTenantRead(ctx, async (tx) => {
      for (const [tableId, list] of byTable) {
        const access = accessByTable.get(tableId) as ResolvedAccess;
        if (!access.actions.includes('edit')) continue;
        const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
        const pred = access.rowPredicate.edit ?? null;
        const cond = pred ? sql`and (${predicateSql(pred)})` : sql``;
        const titleCol = meta.table.titleColumnId ? [...meta.columnsByKey.values()].find((c) => c.id === meta.table.titleColumnId) : undefined;
        const titleExpr = titleCol && !isHidden(access.columns, titleCol.key) ? sql`r.${sql.id(titleCol.physicalName)}::text` : sql`null::text`;
        const { rel, guard } = tableRef(meta);
        if (titles === null) {
          const ids = await sql<{ id: string }>`select r.id from ${rel} as r where ${guard} and r.id = any(${list.map((r) => r.rowId as string)}::uuid[]) ${cond}`.execute(tx);
          const rows = new Set(ids.rows.map((x) => x.id));
          for (const r of list) if (rows.has(r.rowId as string)) out.add(r.id);
          continue;
        }
        // the status columns come along: a `hidden` state lock on the title column hides it on a row in that state (the row read's rule)
        const statusCols = hiddenReadKeys(meta, ctx.actor, access).flatMap((k) => (meta.columnsByKey.get(k) ? [meta.columnsByKey.get(k)!.physicalName] : []));
        const statusSel = statusCols.length > 0 ? sql`, ${sql.join(statusCols.map((n) => sql`r.${sql.id(n)} as ${sql.id(n)}`))}` : sql``;
        const found = await sql<Record<string, unknown> & { id: string; row_no: string; title: string | null }>`
          select r.id, r.row_no, ${titleExpr} as title${statusSel} from ${rel} as r where ${guard} and r.id = any(${list.map((r) => r.rowId as string)}::uuid[]) ${cond}`.execute(tx);
        const locked = await lockHiddenForRows(tx, meta, access, ctx.actor, found.rows);
        const visible = new Map(found.rows.map((x) => [x.id, locked.get(x.id)?.has(titleCol?.key ?? '') ? { ...x, title: null } : x]));
        const hiddenTitle = titleCol !== undefined && isHidden(access.columns, titleCol.key);
        const lockedTitle = new Set(found.rows.filter((x) => locked.get(x.id)?.has(titleCol?.key ?? '')).map((x) => x.id));
        // a record that was archived while its run waits keeps its title, marked (only rows the caller can already edit and see)
        const archived = hiddenTitle ? new Set<string>() : await archivedAmong(tx, meta, [...visible.keys()]);
        for (const r of list) {
          const row = visible.get(r.rowId as string);
          if (!row) continue;
          out.add(r.id);
          const trimmed = typeof row.title === 'string' ? row.title.trim() : '';
          titles.set(titleKey(tableId, r.rowId as string), hiddenTitle || lockedTitle.has(row.id) ? null : markArchived(trimmed !== '' ? trimmed : displayId(meta.table.recordPrefix, Number(row.row_no)), archived.has(row.id)));
        }
      }
    });
    return out;
  }
}

/** What a scan needs: the candidate filter and the accept step. */
interface ScanSpec<T> {
  withActed?: boolean;
  where: () => RawBuilder<unknown>[];
  accept: (batch: CandidateRow[]) => Promise<{ run: SummaryRow; item: T }[]>;
}

interface CandidateRow extends SummaryRow {
  startedBy: string | null;
  /** the caller appears as `run_history.actor_id` (selected only for Recent runs) */
  acted: boolean;
}
