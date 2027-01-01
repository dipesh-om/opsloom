import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { LIMITS, type ListRowsParams, type ListRowsQuery, type ListRowsResult, type MaskSpec, type ResolvedAccess, type SortSpec, type TableMeta, type ViewAsSubject } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../../common/access/row-access.port';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { isPgError, mapPgError } from '../../../db/pg-errors';
import { AccessService } from '../../access/access.service';
import { assertPermission } from '../../tables/permission';
import { TableCatalog } from '../../tables/table-catalog';
import { toViewDTO, VIEW_COLUMNS, type ViewRow } from '../../tables/views/views.service';
import { assertReadable, assertViewable, visibleColumns } from './access-scope';
import { compileListSql, countSource, toQuery } from './compile';
import { assertCursorFor, nextCursorOf } from './keyset';
import { assertClausesVisible, assertLimit, assertSortable, assertSortList, checkCursor, parseListRowsParams, parseTz, parseViewAs, sortsOf, validateClauses, withSorts } from './params';
import { lockReadKeys, lockedForRows, maskReadKeys, masksForRows } from '../row-masks';
import { hiddenReadKeys, lockDropFor, lockedAccess, lockHiddenForRows, withPredicateColumns } from '../row-lock-hidden';
import { predicateOf } from './predicate-columns';
import { toRowDTO } from '../row-mapper';
import { hydrateLinkTitles, type LinkTarget } from './row-reader';
import { computeTotal } from './total';
import { keepReplicaEligible, readTx, type ReadOpts } from './read-route';
import { EXPORT_BATCH, exportChunks, exportFilename } from './export';
import type { AccessLevel, FacetParams, FacetQuery, FacetResult } from '@wb/types';
import { facetColumn, runFacet, type FacetMode } from './facets';
import { parseFacetParams } from './params';
import { behaviourOf } from './column-behaviour';
import { globalSearch, type GlobalSearchOpts } from './global-search';
import type { SearchHitDTO } from '@wb/types';

/**
 * Tuning knobs a test overrides on an instance built by hand (`new QueryService(db, {clock: () => fixedDate})`), not
 * through Nest DI (an interface has no runtime type for Nest to resolve as a constructor dependency; Task 6's
 * `QueryTuning.exactCountMax`/`countTimeoutMs` extend this the same way).
 */
export interface QueryTuning {
  /** Injected "now" for relative-date filters (Task 4) and the export file name. Default: `() => new Date()`. */
  clock: () => Date;
  statementTimeoutMs: number;
  /** `total` is exact while the planner estimate is at most this (LIMITS.exactCountMax). */
  exactCountMax: number;
  /** statement_timeout of the exact count (1500 ms); on timeout the estimate is returned. */
  countTimeoutMs: number;
  /** Test only (refused unless NODE_ENV === 'test'): sleep 50 ms before the count / the page so a tiny timeout fires. */
  forceSlowCount?: boolean;
  forceSlowList?: boolean;
}

const DEFAULT_TUNING: QueryTuning = {
  clock: () => new Date(),
  statementTimeoutMs: LIMITS.statementTimeoutMs,
  exactCountMax: LIMITS.exactCountMax,
  countTimeoutMs: 1500,
};

/**
 * (02 §3 RowsModule, B) Reads over generated tables. `list`: filters compiled by
 * filter-compiler.ts, one sort with keyset paging on (column, id) and nulls last (keyset.ts), and the exact/estimated
 * `total` (total.ts). `q.search` is matched by search.ts against the reader's column access (Task 7). The reader's access (Task 8) is
 * resolved once per request: the action check, the row scope ANDed into the page and the `total`, the visible columns and
 * `viewAs` (needs `manage_access`; read-only). The service takes the `limit` it is given: LIMITS.pageSizeMax is enforced in the controller so L can pass up to 5000.
 */
/** The facet column's link target with the meta re-read in the facet transaction. */
const facetTarget = (t: LinkTarget | undefined, metas: Map<string, TableMeta>): LinkTarget | undefined =>
  t ? { ...t, meta: metas.get(t.meta.table.id) ?? t.meta } : undefined;

@Injectable()
export class QueryService {
  #tuning: QueryTuning = DEFAULT_TUNING;
  readonly #log = new Logger(QueryService.name);
  /** `ws:setting` pairs already warned about as invalid zones: the warning is once per bad value, not per read. */
  readonly #warnedTz = new Set<string>();

  constructor(
    private readonly db: DbService,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    // `accessFor` (viewAs) is not on the port; optional so hand-built instances (tests) need not pass it.
    @Optional() private readonly accessService?: AccessService,
    @Optional() private readonly catalog: TableCatalog = new TableCatalog(),
  ) {}

  /** Test-only override point (Task 4's `clock`, Task 6's count/timeout tuning); production code never calls this. */
  withTuning(tuning: Partial<QueryTuning>): this {
    if ((tuning.forceSlowCount || tuning.forceSlowList) && process.env.NODE_ENV !== 'test')
      throw new Error('QueryService: forceSlowCount/forceSlowList are test-only');
    this.#tuning = { ...this.#tuning, ...tuning };
    return this;
  }

  /**
   * (Task 13) `q.viewId`: the saved view's filters, sort and search apply for each of the three the request omits
   * (`filters` empty, `sort`/`search` unset); the view is read as the caller (shared, or their own personal view; else
   * `not_found`) and pruned of stale columns for the caller's access. The merged sort list is `q.sorts ?? [q.sort] ??
   * view.sorts ?? [DEFAULT_SORT]` (a request's list replaces the view's whole), checked against the cursor and the caller's access. Without `viewId`, returns `q` unchanged.
   */
  async resolveView(ctx: TenantContext, table: TableMeta, q: ListRowsQuery, resolved?: ResolvedAccess, opts: ReadOpts = {}): Promise<ListRowsQuery> {
    if (q.sort !== undefined && q.sorts !== undefined) throw new PlatformError('invalid_filter', 'Send sort or sorts, not both');
    if (q.sorts !== undefined) assertSortList(q.sorts); // an empty list is refused, not defaulted
    if (!q.viewId) return q;
    const access = resolved ?? (await this.#widen(ctx, table, await keepReplicaEligible(opts.read, () => this.access.effectiveAccess(ctx, table.table.id)), opts.read));
    // views are small and read-after-write by the same user: always the primary (only the request flag is kept clear)
    const row = await keepReplicaEligible(opts.read, () =>
      this.db.withTenant(
      ctx,
      async (tx) =>
        (
          await sql<ViewRow>`
          select ${VIEW_COLUMNS} from public.table_views
          where workspace_id = ${ctx.workspaceId}::uuid and id = ${q.viewId}::uuid and table_id = ${table.table.id}::uuid
            and (scope = 'shared' or owner_id = ${ctx.actor.userId}::uuid)`.execute(tx)
        ).rows[0],
    ));
    if (!row) throw new PlatformError('not_found', 'Not found');
    const view = toViewDTO(row, table, access);
    // Pruning drops only stale columns; a kept clause that no longer fits its column (a type change since it was saved)
    // is `invalid_filter` here, not a compiler Error (500). Explicit filters replace the view's, so they are not checked.
    if (!q.filters.length) validateClauses(table, view.filters, predicateOf(access));
    // the request's sorts replace the view's as a whole list (never key by key)
    if (q.sorts === undefined && q.sort === undefined && view.sorts.length) assertSortList(view.sorts); // read back from jsonb
    const sorts = q.sorts ?? (q.sort ? [q.sort] : view.sorts.length ? view.sorts : sortsOf({}));
    assertSortList(sorts);
    if (q.after !== undefined) checkCursor(q.after, sorts);
    for (const s of sorts) assertSortable(table, s, predicateOf(access));
    const search = q.search ?? view.search ?? undefined;
    return withSorts({ ...q, filters: q.filters.length ? q.filters : view.filters, ...(search !== undefined ? { search } : {}) }, sorts);
  }

  /**
   * The reader's access for this request: `effectiveAccess`, or — with `viewAs` — `AccessService.accessFor(ws, subject,
   * tableId)` after checking `manage_access`, the subject (`unknown_role` 422; not an active member → `not_found`).
   * Read-only, never audited.
   */
  async #accessOf(ctx: TenantContext, tableId: string, viewAs?: ViewAsSubject, read?: ReadOpts['read']): Promise<ResolvedAccess> {
    if (!viewAs) return keepReplicaEligible(read, () => this.access.effectiveAccess(ctx, tableId));
    if (!this.accessService) throw new Error('QueryService: viewAs needs AccessService');
    await keepReplicaEligible(read, () => this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_access');
      if ('roleKey' in viewAs) {
        const r = await sql`select 1 from public.workspace_roles where workspace_id = ${ctx.workspaceId}::uuid and key = ${viewAs.roleKey}`.execute(tx);
        if (r.rows.length === 0) throw new PlatformError('unknown_role', `There is no role "${viewAs.roleKey}" in this workspace.`, { key: viewAs.roleKey });
      } else {
        const r = await sql<{ status: string }>`
          select status from public.workspace_members where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${viewAs.userId}::uuid`.execute(tx);
        if (r.rows[0]?.status !== 'active') throw new PlatformError('not_found', 'Not found');
      }
    }));
    return this.accessService.accessFor(ctx.workspaceId, viewAs, tableId);
  }

  /** `GET /v1/tables/:id/rows`: access → `assertViewable` → params (workspace time zone as default) → `#list`. */
  async listForRequest(ctx: TenantContext, tableId: string, params: ListRowsParams, opts: ReadOpts = {}): Promise<ListRowsResult> {
    const viewAs = parseViewAs(params.viewAs);
    const { table, tz } = await this.#metaAndTz(ctx, tableId, opts.read);
    const access = await this.#accessOf(ctx, tableId, viewAs, opts.read);
    assertViewable(access);
    const req = parseListRowsParams(params, table, { tz });
    return this.#list(ctx, table, req, access, viewAs, opts.read, true);
  }

  /** Table meta and workspace zone in one primary transaction (kept replica-eligible, see `keepReplicaEligible`). */
  #metaAndTz(ctx: TenantContext, tableId: string, read: ReadOpts['read']): Promise<{ table: TableMeta; tz: string }> {
    return keepReplicaEligible(read, () =>
      this.db.withTenant(ctx, async (tx) => ({
        table: await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }),
        tz: await this.#workspaceTz(tx, ctx.workspaceId),
      })),
    );
  }

  /** The workspace's `settings.timezone`, else UTC; a setting that is not a valid IANA zone also falls back to UTC (warned), it never fails a read. */
  async #workspaceTz(tx: Transaction<any>, ws: string): Promise<string> {
    const r = await sql<{ tz: string | null }>`select settings ->> 'timezone' as tz from public.workspaces where id = ${ws}::uuid`.execute(tx);
    const raw = r.rows[0]?.tz;
    if (raw === undefined || raw === null) return 'UTC';
    try {
      return parseTz(raw, 'UTC');
    } catch {
      const seen = `${ws}:${raw}`;
      if (!this.#warnedTz.has(seen)) {
        if (this.#warnedTz.size >= 1000) this.#warnedTz.clear();
        this.#warnedTz.add(seen);
        this.#log.warn(`workspace ${ws} has an invalid settings.timezone; using UTC`);
      }
      return 'UTC';
    }
  }

  /** `opts.viewAs`: list as another role or member (needs `manage_access`; 02 §3). Without `q.tz`, the workspace zone applies. */
  async list(ctx: TenantContext, table: TableMeta, req: ListRowsQuery, opts: { viewAs?: ViewAsSubject } & ReadOpts = {}): Promise<ListRowsResult> {
    // Tenant pin: the generated table's schema comes from the meta, so it must belong to the request's workspace.
    if (table.table.workspaceId !== ctx.workspaceId) throw new Error('QueryService.list: table does not belong to the context workspace');
    const access = await this.#accessOf(ctx, table.table.id, opts.viewAs, opts.read);
    assertViewable(access);
    return this.#list(ctx, table, req, access, opts.viewAs, opts.read);
  }

  /** `masks` (CE-A3): render masked columns; only the row-list route sets it, every other caller of `list` (function bindings, rules, automation) gets the column absent. */
  async #list(ctx: TenantContext, table: TableMeta, req: ListRowsQuery, access: ResolvedAccess, viewAs?: ViewAsSubject, read?: ReadOpts['read'], masks = false): Promise<ListRowsResult> {
    const wide = await this.#widen(ctx, table, access, read);
    const q = await this.resolveView(ctx, table, req, wide, { read });
    assertClausesVisible(table, q.filters, predicateOf(wide));
    const now = this.#tuning.clock();
    const sorts = sortsOf(q);
    for (const s of sorts) assertSortable(table, s, predicateOf(wide));
    const limit = q.limit ?? LIMITS.pageSizeDefault;
    assertLimit(limit); // direct callers: the limit reaches SQL text
    const explicitTz = q.tz === undefined ? undefined : parseTz(q.tz, 'UTC'); // an invalid explicit zone is validation_failed, not an Intl RangeError
    // Throws unknown_column / invalid_filter (unsortable) / invalid_cursor before any statement runs.
    if (q.after !== undefined) assertCursorFor(table, sorts, q.after);
    const targets = await this.#linkTargets(ctx, table, access, viewAs, read);
    // (Task 15a) the page and its total: the only heavy part; on a replica when the caller allows it
    // withMeta: the statements name the freshly read stored names and guard their schema version; a version that moved
    // since (a column added or dropped) re-reads the metas and retries once, then 409 schema_changed
    const ids = [table.table.id, ...[...targets.values()].map((t) => t.meta.table.id)];
    return this.catalog.withMeta((fn) => readTx(this.db, ctx, read, fn), ids, async (tx, metas) => {
      const tz = explicitTz ?? (await this.#workspaceTz(tx, ctx.workspaceId));
      const fresh = new Map([...targets].map(([k, t]) => [k, { ...t, meta: metas.get(t.meta.table.id)! }]));
      return this.#page(tx, metas.get(table.table.id)!, q, { sorts, limit, tz, now, access: wide, targets: fresh, masks, actor: ctx.actor });
    }, { workspaceId: ctx.workspaceId });
  }

  /** The reader's (or viewAs subject's) view of every table a visible link column points to, resolved before the page transaction. */
  async #linkTargets(ctx: TenantContext, table: TableMeta, access: ResolvedAccess, viewAs?: ViewAsSubject, read?: ReadOpts['read']): Promise<Map<string, LinkTarget>> {
    return keepReplicaEligible(read, () => this.#linkTargetsOf(ctx, table, access, viewAs));
  }

  async #linkTargetsOf(ctx: TenantContext, table: TableMeta, access: ResolvedAccess, viewAs?: ViewAsSubject): Promise<Map<string, LinkTarget>> {
    const ids = [...new Set(visibleColumns(table, access).flatMap((c) => (behaviourOf(c).facet.label === 'link' && c.linkTableId ? [c.linkTableId] : [])))];
    const targets = new Map<string, LinkTarget>();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, id, { workspaceId: ctx.workspaceId }));
          // viewAs was authorised once for the request; the targets only need the subject's access.
          const targetAccess = viewAs && this.accessService ? await this.accessService.accessFor(ctx.workspaceId, viewAs, id) : await this.access.effectiveAccess(ctx, id);
          targets.set(id, { meta, access: targetAccess, actor: ctx.actor });
        } catch (e) {
          if (!(e instanceof PlatformError && e.code === 'not_found')) throw e; // a vanished target: its titles stay null
        }
      }),
    );
    return targets;
  }

  /** The page + total statements of `list`; a 57014 from the page itself is `statement_timeout` (a count timeout never gets here). */
  async #page(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tx: Transaction<any>,
    table: TableMeta,
    q: ListRowsQuery,
    p: { sorts: SortSpec[]; limit: number; tz: string; now: Date; access: ResolvedAccess; targets: Map<string, LinkTarget>; masks: boolean; actor: Actor },
  ): Promise<ListRowsResult> {
    const { sorts, limit, tz, now, access, targets } = p;
    const render = p.masks;
    const tuning = this.#tuning;
    try {
      // A bound parameter, like DbService.settingsStatement — `set local` itself takes no parameters.
      await sql`select set_config('statement_timeout', ${`${tuning.statementTimeoutMs}ms`}, true)`.execute(tx);
      if (tuning.forceSlowList) await sql`select pg_sleep(0.05)`.execute(tx);

      const predicate = access.rowPredicate.view ?? null;
      const opts = { tz, now, columns: access.columns, searchColumns: predicateOf(access), alsoSelect: [...new Set([...(render ? [...maskReadKeys(table, access), ...lockReadKeys(table)] : []), ...hiddenReadKeys(table, p.actor, access)])] };
      // the statement is built by compile.ts (pure; the same text scripts/perf-explain.mjs EXPLAINs)
      const stmt = compileListSql(table, { ...q, limit }, predicate, opts);
      const base = countSource(table, q, predicate, opts); // the table name and the page's where, with the table's guard
      const result = await tx.executeQuery(toQuery(stmt));
      const fetched = result.rows as (Record<string, unknown> & { id: string; __k: unknown })[];
      const nextCursor = nextCursorOf(fetched, sorts, limit);
      const pageRows = fetched.slice(0, limit);

      const { total, totalIsEstimate } = await computeTotal(
        tx,
        { rel: base.rel, where: base.where, hasFilters: q.filters.length > 0 || !!q.search || !!predicate },
        { exactCountMax: tuning.exactCountMax, countTimeoutMs: tuning.countTimeoutMs, slowCount: tuning.forceSlowCount },
      );

      const linkTitles = await hydrateLinkTitles(tx, table, pageRows, access, targets);
      const masks = render ? await masksForRows(tx, table, access, pageRows) : new Map<string, Record<string, MaskSpec>>();
      // a `hidden` state lock hides the column on the rows in that state (the status is read from the same record); a dropped column stays in the editor's locked list (the client draws the empty cell read-only)
      const dropped = await lockHiddenForRows(tx, table, access, p.actor, pageRows);
      const locked = render ? await lockedForRows(tx, table, access, pageRows) : new Map<string, string[]>();
      const rows = pageRows.map((rec) => toRowDTO(table, rec, lockedAccess(access, dropped.get(rec.id)), linkTitles, masks.get(rec.id), locked.get(rec.id)));
      return { rows, nextCursor, total, totalIsEstimate };
    } catch (e) {
      if (isPgError(e) && e.code === '57014') throw mapPgError(e);
      throw e;
    }
  }

  // ---- Tasks 9/10: facets and group counts (logic in facets.ts) ----

  /** `QueryService.facets(ctx, table, columnKey, q)` (02 §3): the cascading facet of one column; `opts.viewAs` as in `list`. */
  facets(ctx: TenantContext, table: TableMeta, columnKey: string, q: FacetQuery, opts: { viewAs?: ViewAsSubject } & ReadOpts = {}): Promise<FacetResult> {
    return this.#facetOf(ctx, table, columnKey, q, 'facets', opts.viewAs, opts.read);
  }

  /** Group counts of one column: every filter applies, groups ordered by value (Task 10). */
  groupCounts(ctx: TenantContext, table: TableMeta, columnKey: string, q: FacetQuery, opts: { viewAs?: ViewAsSubject } & ReadOpts = {}): Promise<FacetResult> {
    return this.#facetOf(ctx, table, columnKey, q, 'groups', opts.viewAs, opts.read);
  }

  /** SLH-E1: `access` with the predicate map (`predicateColumns`) when a state lock may hide a column from this reader; otherwise `access` itself. */
  async #widen<A extends ResolvedAccess>(ctx: TenantContext, table: TableMeta, access: A, read?: ReadOpts['read']): Promise<A & { predicateColumns?: Record<string, AccessLevel> }> {
    if (!lockDropFor(ctx.actor, access) || table.table.workflows.length === 0) return access;
    return keepReplicaEligible(read, () => this.db.withTenant(ctx, (tx) => withPredicateColumns(tx, table, access, ctx.actor)));
  }

  /** `GET /v1/tables/:id/facets/:columnId` (or group-counts): access → `assertViewable` → params → column by id → facet. */
  async facetsForRequest(ctx: TenantContext, tableId: string, columnId: string, params: FacetParams, mode: FacetMode = 'facets', opts: ReadOpts = {}): Promise<FacetResult> {
    const viewAs = parseViewAs(params.viewAs);
    const { table, tz } = await this.#metaAndTz(ctx, tableId, opts.read);
    const access = await this.#accessOf(ctx, tableId, viewAs, opts.read);
    assertViewable(access);
    const req = parseFacetParams(params, table, { tz });
    const column = [...table.columnsByKey.values()].find((c) => c.id === columnId && !c.deletedAt);
    if (!column) throw new PlatformError('not_found', 'Not found');
    return this.#facetWith(ctx, table, column.key, req, mode, access, viewAs, opts.read);
  }

  async #facetOf(ctx: TenantContext, table: TableMeta, columnKey: string, q: FacetQuery, mode: FacetMode, viewAs?: ViewAsSubject, read?: ReadOpts['read']): Promise<FacetResult> {
    if (table.table.workspaceId !== ctx.workspaceId) throw new Error('QueryService.facets: table does not belong to the context workspace');
    const access = await this.#accessOf(ctx, table.table.id, viewAs, read);
    assertViewable(access);
    return this.#facetWith(ctx, table, columnKey, q, mode, access, viewAs, read);
  }

  /** A 57014 anywhere in the facet transaction is `{values: [], partial: true}` (Global Constraints), never an error. */
  async #facetWith(ctx: TenantContext, table: TableMeta, columnKey: string, q: FacetQuery, mode: FacetMode, access: ResolvedAccess, viewAs?: ViewAsSubject, read?: ReadOpts['read']): Promise<FacetResult> {
    const wide = await this.#widen(ctx, table, access, read);
    const column = facetColumn(table, columnKey, predicateOf(wide));
    if (q.limit !== undefined) assertLimit(q.limit);
    const explicitTz = q.tz === undefined ? undefined : parseTz(q.tz, 'UTC');
    assertClausesVisible(table, q.filters, predicateOf(wide));
    const targets = behaviourOf(column).facet.label === 'link' ? await this.#linkTargets(ctx, table, access, viewAs, read) : new Map<string, LinkTarget>();
    const now = this.#tuning.clock();
    const tuning = this.#tuning;
    try {
      const ids = [table.table.id, ...[...targets.values()].map((t) => t.meta.table.id)];
      return await this.catalog.withMeta((fn) => readTx(this.db, ctx, read, fn), ids, async (tx, metas) =>
        runFacet(tx, {
          meta: metas.get(table.table.id)!,
          column,
          q,
          access: wide,
          tz: explicitTz ?? (await this.#workspaceTz(tx, ctx.workspaceId)),
          now,
          mode,
          target: facetTarget(column.linkTableId ? targets.get(column.linkTableId) : undefined, metas),
          timeoutMs: tuning.statementTimeoutMs,
          slow: tuning.forceSlowList,
        }),
      { workspaceId: ctx.workspaceId });
    } catch (e) {
      if (isPgError(e) && e.code === '57014') return { values: [], partial: true };
      throw e;
    }
  }

  /**
   * (Task 11) `GET /v1/tables/:id/export`: the whole filtered result as CSV text chunks, paged by keyset (export.ts).
   * Needs the `export` action (403 `t:export`), then `view`; `viewAs` is refused (an export is not a preview);
   * `limit`/`after` are ignored. The first batch is read before this returns, so bad parameters and an early
   * timeout are ordinary error responses. The row scope is `rowPredicate.export` AND `rowPredicate.view`.
   */
  async exportCsv(
    ctx: TenantContext,
    tableId: string,
    params: ListRowsParams,
    opts: { batchSize?: number } & ReadOpts = {},
  ): Promise<{ filename: string; chunks: AsyncGenerator<string, void, void> }> {
    if (params.viewAs !== undefined) throw new PlatformError('validation_failed', 'viewAs is not supported for export', { issues: [{ path: ['viewAs'], message: 'not supported' }] });
    const { table, tz } = await this.#metaAndTz(ctx, tableId, opts.read);
    const access = await this.#accessOf(ctx, tableId, undefined, opts.read);
    assertViewable(access); // first: a table the caller cannot view must not answer 403 (existence)
    assertReadable(access, 'export');
    const { after: _after, limit: _limit, ...rest } = params;
    const wide = await this.#widen(ctx, table, access, opts.read);
    const q = await this.resolveView(ctx, table, parseListRowsParams(rest, table, { tz }), wide, { read: opts.read });
    assertClausesVisible(table, q.filters, predicateOf(wide));
    const sorts = sortsOf(q);
    for (const s of sorts) assertSortable(table, s, predicateOf(wide));
    const targets = await this.#linkTargets(ctx, table, access, undefined, opts.read);
    const now = this.#tuning.clock();
    const chunks = exportChunks(this.db, {
      ctx, table, q, sorts, tz: q.tz ?? tz, now, access: wide, targets,
      batchSize: opts.batchSize ?? EXPORT_BATCH,
      ...(opts.read ? { read: opts.read } : {}),
      statementTimeoutMs: this.#tuning.statementTimeoutMs,
      slow: this.#tuning.forceSlowList,
    });
    const first = await chunks.next();
    async function* all(): AsyncGenerator<string, void, void> {
      try {
        if (!first.done) yield first.value;
        yield* chunks;
      } finally {
        // a consumer that stops while the prefetched chunk is out must still close `chunks` (its partial audit)
        await chunks.return();
      }
    }
    return { filename: exportFilename(table.table.key, now), chunks: all() };
  }
  /** (Task 12) Workspace-wide search over the tables the actor can view (global-search.ts: order, caps, timeouts). */
  globalSearch(ctx: TenantContext, q: string, opts: GlobalSearchOpts & ReadOpts): Promise<SearchHitDTO[]> {
    return globalSearch(
      { db: this.db, access: this.access, catalog: this.catalog, statementTimeoutMs: this.#tuning.statementTimeoutMs, slow: this.#tuning.forceSlowList },
      ctx,
      q,
      opts,
    );
  }
}
