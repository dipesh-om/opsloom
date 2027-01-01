import { Inject, Injectable } from '@nestjs/common';
import { flattenClauses, REPORT_LIMITS, type FilterItem, type JsonLogic, type SqlPredicate, type MyReportItem, type ReportAccessDTO, type ReportAccessPutRequest, type ReportMeasure, type TableMeta } from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import { bindActor, compileScope, scopeRefs } from '../access/scope';
import { behaviourOf } from '../rows/query/column-behaviour';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import type { PostCommit } from '../../common/post-commit';
import type { Actor, TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB, Reports } from '../../db/schema.generated';
import { TableCatalog } from '../tables/table-catalog';
import { AuditService } from '../workspace/audit.service';
import { PermissionService } from '../workspace/permission.service';
import type { ResolvedDefinition } from './definition';
import { columnsReadByTable, hiddenColumnsRead, isHiddenLevel } from './report-owner-access';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { blankingOf } from './report-overrides';
import { lockReport } from './report-lock';
import { queueOverrideRebuilds } from './report-rebuild';
import { withPredicateColumns } from '../rows/row-lock-hidden';

// Report access (Track AN Task 25, spec §8.1). Every check fails closed. Not implemented here (later work): scope
// dimensions (§8.3: a scoped reader is always refused). A hidden-measure override (§8.4) lets a reader read an aggregate over a
// hidden column; the stored overrides are re-checked against the definition actually read on every read (`overrideCover`) and
// any doubt leaves the reader with 422 `hidden_column` (design note docs/architecture/design/ce-l4-kmin.md §11.1).

type ReportRow = Selectable<Reports>;

/** One table a report reads, as the reader's access sees it. */
export interface TableFacts {
  key: string;
  canView: boolean;
  /** Keys of the columns the report reads that are hidden from the reader. */
  hiddenRead: string[];
  /** SLH-E3: the subset of `hiddenRead` hidden by a workflow state lock (an aggregate over every row would reveal it), not by the table's own access. */
  stateLocked?: string[];
  /** The reader has a row scope on the table. */
  scoped: boolean;
  /** (SP-CB-11) The scope is decided by the report's scope dimensions (`coverScope`); absent = not covered (fail closed). */
  covered?: boolean;
  /** `table.path` of every scope variable no scope dimension covers; empty or absent = `<table>.*`. */
  missing?: string[];
}

/**
 * Steps 4 and 5 of §8.1 as one decision: a table the reader cannot view is a 404 (the report is not theirs to see), then a
 * hidden column read is 422 `hidden_column`, then any row scope is 403 `report_scope_unsupported` (no scope dimensions yet).
 * Null when the tables allow the read.
 */
export function tableVerdict(tables: readonly TableFacts[]): PlatformError | null {
  if (tables.some((t) => !t.canView)) return notFound();
  const hidden = tables.flatMap((t) => t.hiddenRead.map((c) => `${t.key}.${c}`));
  if (hidden.length > 0) {
    const onlyState = hidden.length === tables.reduce((n, t) => n + (t.stateLocked?.length ?? 0), 0);
    return new PlatformError('hidden_column', 'This report reads a column that is hidden from you.', { columns: hidden, ...(onlyState ? { reason: 'state_lock' } : {}) });
  }
  const missing = tables.filter((t) => t.scoped && t.covered !== true).flatMap((t) => (t.missing && t.missing.length > 0 ? t.missing : [`${t.key}.*`]));
  if (missing.length > 0) return new PlatformError('report_scope_unsupported', 'Your row scope is not covered by this report.', { missing });
  return null;
}

/** Why a role cannot read the report, for the Access tab (`coverage[].reasons`); empty when it can. */
export function coverageReasons(tables: readonly TableFacts[]): string[] {
  return tables.flatMap((t) => [
    ...(t.canView ? [] : [`no_view:${t.key}`]),
    ...t.hiddenRead.map((c) => `hidden_column:${t.key}.${c}`),
    ...(t.scoped && t.covered !== true ? [`scope_unsupported:${t.key}`] : []),
  ]);
}

/** A measure `where` on a column the report also groups by (design note §3.2: refused on an overridden report, it can make a cell structurally empty or a group's size readable). */
export function whereOnDimension(m: ReportMeasure, dimensions: readonly { ref: string }[]): boolean {
  const where = (m as { where?: FilterItem[] }).where;
  if (!where || where.length === 0) return false;
  const refs = new Set(dimensions.map((d) => d.ref));
  return flattenClauses(where).some((c) => refs.has(c.clause.column));
}

/** The aggregates an override may cover: those that blank cleanly. `min`, `max` and `distinct` return a raw value. */
export const OVERRIDABLE_FNS: ReadonlySet<ReportMeasure['fn']> = new Set(['count', 'sum', 'avg', 'percent']);

export interface OverrideInput {
  measureKey: string;
  roleKey: string;
  kMin: number | null;
}

export type OverrideProblemCode = 'unknown_measure' | 'override_aggregate' | 'override_floor' | 'duplicate_override' | 'override_ratio_inputs' | 'override_measure_where_dimension';

/**
 * Problems with the overrides of a PUT, as 422 codes (k_min design note §2, §8): the measure must exist and use an overridable
 * aggregate (`override_aggregate`); a (measure, role) may appear once (`duplicate_override`); a ratio percent needs its numerator
 * and denominator overridden for the same role (`override_ratio_inputs`); and `kMin` must keep the floor, `null` (no blanking)
 * or lower being for an owner or admin only (`override_floor`). The floor is checked only for rows that are new or changed
 * against `existing` (key `measure/role` to stored k), with `floor` the workspace's `settings.reports.kMinFloor`, so a manager can keep an owner-lowered override by sending it back.
 * Pure, so it is tested without a database.
 */
export function overrideProblems(
  measures: readonly ReportMeasure[],
  overrides: readonly OverrideInput[],
  bypass: boolean,
  existing: ReadonlyMap<string, number | null> = new Map(),
  floor: number = REPORT_LIMITS.kMinFloor,
  dimensions: readonly { ref: string }[] = [],
): { code: OverrideProblemCode; measureKey: string; roleKey: string }[] {
  const byKey = new Map(measures.map((m) => [m.key, m]));
  const out: { code: OverrideProblemCode; measureKey: string; roleKey: string }[] = [];
  const idOf = (o: { measureKey: string; roleKey: string }) => JSON.stringify([o.measureKey, o.roleKey]);
  const seen = new Set<string>();
  for (const o of overrides) {
    const m = byKey.get(o.measureKey);
    const at = { measureKey: o.measureKey, roleKey: o.roleKey };
    if (seen.has(idOf(o))) {
      out.push({ code: 'duplicate_override', ...at });
      continue;
    }
    seen.add(idOf(o));
    if (!m) out.push({ code: 'unknown_measure', ...at });
    else if (!OVERRIDABLE_FNS.has(m.fn)) out.push({ code: 'override_aggregate', ...at });
    else {
      if (m.fn === 'percent' && 'numerator' in m) {
        const has = (k: string) => overrides.some((x) => x.measureKey === k && x.roleKey === o.roleKey);
        if (!has(m.numerator) || !has(m.denominator)) out.push({ code: 'override_ratio_inputs', ...at });
      }
      if (whereOnDimension(m, dimensions)) out.push({ code: 'override_measure_where_dimension', ...at });
      const key = `${o.measureKey}/${o.roleKey}`;
      const unchanged = existing.has(key) && existing.get(key) === o.kMin;
      if (!bypass && !unchanged && (o.kMin === null || o.kMin < floor)) out.push({ code: 'override_floor', ...at });
    }
  }
  return out;
}

/** The full §8.1 order. `bypass` is owner or admin (steps 3-5 are skipped, the status still applies). */
export function readVerdict(f: { bypass: boolean; granted: boolean; tables: readonly TableFacts[]; status: string; hasData: boolean }): PlatformError | null {
  if (!f.bypass) {
    if (!f.granted) return notFound();
    const t = tableVerdict(f.tables);
    if (t) return t;
  }
  // `failed` with data from an earlier build is shown with a warning; every other status is not readable
  const readable = f.status === 'ready' || (f.status === 'failed' && f.hasData);
  return readable ? null : new PlatformError('report_not_ready', 'This report has not been built yet.', { status: f.status });
}

/** Every table a stored definition reads: the source and each join target. */
export const tablesOf = (def: ResolvedDefinition): string[] => [...new Set([def.source.tableId, ...def.joins.map((j) => j.tableId)])];

/** One stored override, as the cover check sees it. */
export interface CoverRow {
  measureKey: string;
  roleKey: string;
  kMin: number | null;
}

/**
 * Whether the stored overrides of the reader's roles cover EVERY hidden column the definition reads (k_min design note §11.1),
 * judged against the definition actually read: dimensions, filters, join links and a state source's status column may not read a
 * hidden column at all; each measure that reads one needs an override row for the reader, an aggregate that is still overridable
 * (an override on a measure that changed since it was saved, or is gone, covers nothing) and no masked column. `blank` is true when
 * a covering row has a k (all `null` = the owner chose not to blank). Pure.
 */
export function overrideCover(
  def: ResolvedDefinition,
  levels: ReadonlyMap<string, Readonly<Record<string, string>>>,
  keyOf: (tableId: string, columnId: string) => string | undefined,
  rows: readonly CoverRow[],
  masked: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): { ok: boolean; blank: boolean } {
  if (hiddenColumnsRead(def, levels, keyOf, 'rest').length > 0) return { ok: false, blank: false };
  let blank = false;
  for (const m of def.measures) {
    const cols = columnsReadByTable({ ...def, measures: [m] }, 'measures');
    if (hiddenColumnsRead(def, levels, keyOf, cols).length === 0) continue;
    const mine = rows.filter((r) => r.measureKey === m.key);
    if (mine.length === 0 || !OVERRIDABLE_FNS.has(m.fn)) return { ok: false, blank: false };
    for (const [tableId, ids] of cols) for (const id of ids) if (masked.get(tableId)?.has(keyOf(tableId, id) ?? '')) return { ok: false, blank: false };
    if (mine.some((r) => r.kMin !== null)) blank = true;
  }
  if (def.measures.some((m) => rows.some((r) => r.measureKey === m.key) && whereOnDimension(m, def.dimensions))) return { ok: false, blank: false };
  return { ok: true, blank };
}

/** `p` with its `$n` parameters renumbered by `offset`. */
const shifted = (p: SqlPredicate, offset: number): string => p.sql.replace(/\$(\d+)/g, (_, n: string) => `$${Number(n) + offset}`);

/** Renumbers and concatenates already-bound predicates into one `(p1) or (p2) or …` (as the row reads OR their roles). */
export function orBound(preds: SqlPredicate[]): SqlPredicate {
  if (preds.length === 1) return preds[0]!;
  let params: unknown[] = [];
  const parts = preds.map((p) => {
    const text = shifted(p, params.length);
    params = params.concat(p.params);
    return `(${text})`;
  });
  return { sql: parts.join(' or '), params };
}

/** The same, joined with `and`. */
export function andBound(preds: SqlPredicate[]): SqlPredicate {
  if (preds.length === 1) return preds[0]!;
  let params: unknown[] = [];
  const parts = preds.map((p) => {
    const text = shifted(p, params.length);
    params = params.concat(p.params);
    return `(${text})`;
  });
  return { sql: parts.join(' and '), params };
}

/** More free-text scope dimensions than this are not covered: the NULL / '' combinations below grow as 2^n. */
const MAX_TEXT_SCOPE_DIMS = 4;

/**
 * Free-text and option dimensions are built as `nullif(col, '')`, so one view group holds the rows whose value is NULL and the rows
 * whose value is '' (report-compiler `dimensionSql`), but a row scope tells the two apart (`== null` keeps NULL, hides ''). A group is
 * therefore visible only if EVERY value it may stand for passes the scope: the view value as is, and, for each subset of its text
 * dimensions that are NULL in the view, the same row with those set to ''. Returns `pred` ANDed with those variants.
 */
function everyEmptyForm(pred: SqlPredicate, dims: readonly string[], textDims: readonly string[]): SqlPredicate {
  if (textDims.length === 0) return pred;
  const q = (k: string): string => `"${k.replace(/"/g, '""')}"`;
  const out: SqlPredicate[] = [pred];
  for (let mask = 1; mask < 1 << textDims.length; mask++) {
    const empty = textDims.filter((_, i) => (mask >> i) & 1);
    const cols = dims.map((d) => (empty.includes(d) ? `''::text as ${q(d)}` : `"r".${q(d)} as ${q(d)}`)).join(', ');
    const allNull = empty.map((d) => `"r".${q(d)} is null`).join(' and ');
    out.push({ sql: `(not (${allNull}) or exists (select 1 from (select ${cols}) "r" where ${pred.sql}))`, params: pred.params });
  }
  return andBound(out);
}

/**
 * (SP-CB-11, design note R2-R5, R13) Decides a reader's `view` scopes on the SOURCE table from the report's scope dimensions.
 * Covered when every `row.<col>` variable is a plain source column that is the `ref` of a `scope: true` dimension (current, not
 * bucketed); the scopes are then compiled over a synthetic table whose columns are those dimensions (view column names), bound to
 * the actor and OR-ed. Anything else (an unmarked dimension, `row.id`, `created_by`, a link path, a compile failure) is missing:
 * the caller refuses the read. Pure apart from `compileScope`.
 */
export function coverScope(def: ResolvedDefinition, meta: TableMeta, scopes: readonly JsonLogic[], actor: Actor): { covered: true; predicate: SqlPredicate } | { covered: false; missing: string[] } {
  const keyById = new Map(meta.table.columns.map((c) => [c.id, c.key]));
  const byKey = new Map<string, string>(); // source column key -> dimension key
  for (const d of def.dimensions) {
    if (d.scope !== true || d.bucket !== undefined || d.at === 'at_time') continue;
    const k = keyById.get(d.ref);
    if (k !== undefined && meta.columnsByKey.has(k)) byKey.set(k, d.key);
  }
  const missing = new Set<string>();
  for (const sc of scopes) {
    for (const v of scopeRefs(sc).rowVars) {
      const path = v.replace(/^row\./, '');
      if (path.includes('.') || !byKey.has(path)) missing.add(`${meta.table.key}.${path}`);
    }
  }
  if (missing.size > 0) return { covered: false, missing: [...missing] };
  const columnsByKey: TableMeta['columnsByKey'] = new Map();
  for (const [k, dim] of byKey) columnsByKey.set(k, { ...meta.columnsByKey.get(k)!, physicalName: dim });
  const synthetic: TableMeta = { ...meta, columnsByKey };
  try {
    const textDims = [...byKey].filter(([k]) => behaviourOf(meta.columnsByKey.get(k)!).storage.compare === 'text_ci').map(([, dim]) => dim);
    if (textDims.length > MAX_TEXT_SCOPE_DIMS) return { covered: false, missing: [`${meta.table.key}.*`] };
    const pred = orBound(scopes.map((sc) => bindActor(compileScope(sc, synthetic), actor)));
    return { covered: true, predicate: everyEmptyForm(pred, [...byKey.values()], textDims) };
  } catch {
    return { covered: false, missing: [`${meta.table.key}.*`] }; // a scope that does not compile over the dimensions is not covered
  }
}

export interface Authorized {
  /** The k the built groups are blanked at for this reader (a hidden-measure override with a k covers them), else null. */
  blank: number | null;
  /** The measures with a blanking override, as the build counted their contributors (`__km`); empty when `blank` is null. */
  blankKeys: string[];
  row: ReportRow;
  /** The built definition (`live_definition`): what the view holds. */
  def: ResolvedDefinition;
  metas: Map<string, TableMeta>;
  /** (SP-CB-11) The reader's row scope over the view's dimension columns, null when unrestricted. ANDed into every read. */
  scope: SqlPredicate | null;
}

@Injectable()
export class ReportAccessService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly permissions: PermissionService,
    private readonly tables: TableCatalog,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
  ) {}

  /** 404 unless `settings.reports.enabled` is true. */
  async assertEnabled(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
    const r = await sql<{ on: boolean }>`select coalesce(settings #>> '{reports,enabled}' = 'true', false) as on from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx);
    if (r.rows[0]?.on !== true) throw notFound();
  }

  async #row(tx: Transaction<DB>, ctx: TenantContext, id: string, forUpdate = false): Promise<ReportRow> {
    const q = tx.selectFrom('reports').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).where('deleted_at', 'is', null);
    const row = await (forUpdate ? q.forUpdate() : q).executeTakeFirst();
    if (!row) throw notFound();
    return row;
  }

  /**
   * Design note B2: the owner or an admin, or an actor who can read every column the report reads (the draft and the live definition), by
   * their own table and column access. Fails closed: a table that cannot be loaded or viewed, or a column that does not resolve, is a no.
   * Shared by the definition edit and by adding / removing overrides, so neither can be used to get round the other.
   */
  async readsEveryColumn(tx: Transaction<DB>, ctx: TenantContext, rep: Pick<ReportRow, 'definition' | 'live_definition'>): Promise<boolean> {
    if (this.#bypass(ctx.actor)) return true;
    for (const def of [rep.definition, rep.live_definition]) {
      if (def === null || def === undefined) continue;
      const d = def as unknown as ResolvedDefinition;
      const f = await this.#facts(tx, ctx, ctx.actor, d, await this.#metas(tx, ctx, d));
      if (f.tables.some((t) => !t.canView || t.hiddenRead.length > 0)) return false;
    }
    return true;
  }

  #bypass = (actor: Actor): boolean => actor.roles.includes('owner') || actor.roles.includes('admin');

  async #accessOf(tx: Transaction<DB>, ctx: TenantContext, actor: Actor, tableId: string) {
    return this.access.effectiveAccessIn ? this.access.effectiveAccessIn(tx, actor, tableId) : this.access.effectiveAccess({ ...ctx, actor }, tableId);
  }

  /** The reader's view of each table the report reads. A table that cannot be loaded or resolved is not viewable (fails closed). */
  async #facts(tx: Transaction<DB>, ctx: TenantContext, actor: Actor, def: ResolvedDefinition, metas: Map<string, TableMeta>): Promise<{ tables: TableFacts[]; levels: Map<string, Readonly<Record<string, string>>>; masked: Map<string, Set<string>>; keyOf: (tableId: string, columnId: string) => string | undefined; scope: SqlPredicate | null }> {
    const out: TableFacts[] = [];
    const levels = new Map<string, Readonly<Record<string, string>>>();
    const masked = new Map<string, Set<string>>();
    const stateByTable = new Map<string, Set<string>>();
    const loaded = new Map<string, { meta: TableMeta; canView: boolean; scoped: boolean }>();
    for (const id of tablesOf(def)) {
      const meta = metas.get(id);
      let a;
      try {
        a = meta ? await this.#accessOf(tx, ctx, actor, id) : undefined;
      } catch (e) {
        if (e instanceof PlatformError && e.code === 'not_found') a = undefined;
        else throw e;
      }
      if (!meta || !a) {
        out.push({ key: meta?.table.key ?? id, canView: false, hiddenRead: [], scoped: false });
        continue;
      }
      // SLH-E3: a report aggregates every row whatever its state, so a column some state hides is hidden for it (for a member), and an
      // override never covers it, like a masked one
      const wide = await withPredicateColumns(tx, meta, a, actor);
      const stateLocked = Object.keys(wide.predicateColumns ?? {}).filter((k) => wide.predicateColumns![k] === 'hidden' && !isHiddenLevel(a.columns[k]));
      levels.set(id, wide.predicateColumns ?? a.columns);
      masked.set(id, new Set([...Object.keys(a.maskedColumns ?? {}), ...stateLocked])); // a masked column is `hidden` in `columns`: an override never covers one
      stateByTable.set(id, new Set(stateLocked));
      loaded.set(id, { meta, canView: a.actions.includes('view'), scoped: a.rowPredicate.view != null });
    }
    const keyOf = (tableId: string, columnId: string): string | undefined => metas.get(tableId)?.table.columns.find((c) => c.id === columnId)?.key;
    const hidden = hiddenColumnsRead(def, levels, keyOf);
    let scope: SqlPredicate | null = null;
    for (const [id, l] of loaded) {
      const facts: TableFacts = { key: l.meta.table.key, canView: l.canView, hiddenRead: hidden.filter((h) => h.tableId === id).map((h) => h.column), stateLocked: hidden.filter((h) => h.tableId === id && stateByTable.get(id)?.has(h.column)).map((h) => h.column), scoped: l.scoped };
      // SP-CB-11: only the source table's scope can be decided by the report's scope dimensions (R4); anything else stays refused
      if (l.scoped && l.canView && id === def.source.tableId && this.access.viewScopesIn) {
        const vs = await this.access.viewScopesIn(tx, actor, id);
        if (vs.kind === 'scoped') {
          const c = coverScope(def, l.meta, vs.scopes, vs.actor);
          if (c.covered) {
            facts.covered = true;
            scope = c.predicate;
          } else facts.missing = c.missing;
        }
      }
      out.push(facts);
    }
    return { tables: out, levels, masked, keyOf, scope };
  }

  async #metas(tx: Transaction<DB>, ctx: TenantContext, def: ResolvedDefinition): Promise<Map<string, TableMeta>> {
    const metas = new Map<string, TableMeta>();
    for (const id of tablesOf(def)) {
      try {
        metas.set(id, await this.tables.load(tx, id, { workspaceId: ctx.workspaceId }));
      } catch (e) {
        if (!(e instanceof PlatformError && e.code === 'not_found')) throw e;
      }
    }
    return metas;
  }

  /**
   * §8.1 for one reader, in `tx` (the caller's primary transaction): 404 for a missing report, no `view` grant, or a table the
   * reader cannot view; 422 `hidden_column` / `report_scope_unsupported`; 409 `report_not_ready`. `export` also needs the
   * `export` grant (403 `forbidden`: the reader already sees the report) and the `export_data` permission.
   */
  async authorize(tx: Transaction<DB>, ctx: TenantContext, id: string, action: 'view' | 'export' = 'view'): Promise<Authorized> {
    await this.assertEnabled(tx, ctx);
    const row = await this.#row(tx, ctx, id);
    const bypass = this.#bypass(ctx.actor);
    const grants = bypass ? [] : await this.#grantedActions(tx, ctx, id, ctx.actor.roles);
    const stored = (row.live_definition ?? row.definition) as unknown as ResolvedDefinition;
    const metas = row.live_definition ? await this.#metas(tx, ctx, stored) : new Map<string, TableMeta>();
    let tables: TableFacts[] = [];
    let blank: number | null = null;
    let blankKeys: string[] = [];
    let scope: SqlPredicate | null = null;
    if (!bypass && grants.includes('view')) {
      const f = await this.#facts(tx, ctx, ctx.actor, stored, metas);
      tables = f.tables;
      scope = f.scope;
      if (tables.some((t) => t.canView && t.hiddenRead.length > 0)) {
        // hidden columns: an override may cover them, judged against the definition actually read; any doubt keeps 422 `hidden_column`
        const cover = await this.#cover(tx, ctx, id, stored, f.levels, f.masked, f.keyOf, ctx.actor.roles);
        if (cover.ok) {
          tables = tables.map((t) => ({ ...t, hiddenRead: [] }));
          if (cover.blank) {
            const plan = await blankingOf(tx, ctx.workspaceId, id);
            blank = plan?.blankBelow ?? null;
            blankKeys = plan?.overridden ?? [];
            if (blank === null) tables = f.tables; // the covering k does not reach the build: fail closed
          }
        }
      }
    }
    const err = readVerdict({ bypass, granted: grants.includes('view'), tables, status: row.status, hasData: row.live_definition !== null && row.last_refresh_at !== null });
    if (err) throw err;
    if (action === 'export') {
      if (!bypass && !grants.includes('export')) throw new PlatformError('forbidden', 'You may view this report but not export it.');
      await this.permissions.require(ctx, 'export_data', tx);
    }
    return { row, def: stored, metas, blank, blankKeys, scope };
  }

  /** The cover check of `overrideCover` for `roles`, with the stored rows and the one-overridden-report-per-(table, column, role) rule (design note §3.2). */
  async #cover(tx: Transaction<DB>, ctx: TenantContext, reportId: string, def: ResolvedDefinition, levels: ReadonlyMap<string, Readonly<Record<string, string>>>, masked: ReadonlyMap<string, ReadonlySet<string>>, keyOf: (t: string, c: string) => string | undefined, roles: readonly string[]): Promise<{ ok: boolean; blank: boolean }> {
    const rows = (
      await sql<{ measure_key: string; role_key: string; k_min: number | null }>`
        select measure_key, role_key, k_min from public.report_measure_overrides
         where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${reportId}::uuid and role_key = any(${[...roles]}::text[])`.execute(tx)
    ).rows.map((r) => ({ measureKey: r.measure_key, roleKey: r.role_key, kMin: r.k_min }));
    if (rows.length === 0) return { ok: false, blank: false };
    // another report with an override over the same column for the same role: both fail closed (a reader could subtract one from the other)
    // the other overrides are matched on ALL the reader's roles, not only the roles overridden here: a user holding two roles reads both reports
    const hidden = (t: string, c: string): boolean => {
      const lv = levels.get(t);
      return lv === undefined || isHiddenLevel(lv[keyOf(t, c) ?? c]); // a table or column not resolved here stays in (fail closed)
    };
    if ((await this.#columnClash(tx, ctx, reportId, def, rows, { against: roles, hidden })).length > 0) return { ok: false, blank: false };
    return overrideCover(def, levels, keyOf, rows, masked);
  }

  /**
   * The overrides of `own` whose measure reads a column (any table, join targets included) that another live report's override
   * for the same role (on a read: for any role the reader holds) also reads. The measure key does not matter (keys are per report), nor does the source table.
   */
  async #columnClash(tx: Transaction<DB>, ctx: TenantContext, reportId: string, def: ResolvedDefinition, own: readonly { measureKey: string; roleKey: string }[], opts: { against?: readonly string[]; hidden?: (tableId: string, columnId: string) => boolean } = {}): Promise<{ measureKey: string; roleKey: string }[]> {
    if (own.length === 0) return [];
    const colsOf = (d: ResolvedDefinition, keys: ReadonlySet<string>): Set<string> => {
      const out = new Set<string>();
      for (const [t, cs] of columnsReadByTable({ ...d, measures: d.measures.filter((m) => keys.has(m.key)) }, 'measures')) for (const c of cs) if (opts.hidden?.(t, c) ?? true) out.add(`${t}/${c}`);
      return out;
    };
    const others = (
      await sql<{ report_id: string; measure_key: string; role_key: string; def: unknown }>`
        select o.report_id, o.measure_key, o.role_key, coalesce(r.live_definition, r.definition) as def
          from public.report_measure_overrides o join public.reports r on r.workspace_id = o.workspace_id and r.id = o.report_id
         where o.workspace_id = ${ctx.workspaceId}::uuid and o.report_id <> ${reportId}::uuid and r.deleted_at is null
           and o.role_key = any(${[...new Set(opts.against ?? own.map((o) => o.roleKey))]}::text[])`.execute(tx)
    ).rows;
    const theirs = new Map<string, { roleKey: string; def: ResolvedDefinition; keys: Set<string> }>();
    for (const o of others) {
      const k = `${o.report_id}/${o.role_key}`;
      if (!theirs.has(k)) theirs.set(k, { roleKey: o.role_key, def: o.def as ResolvedDefinition, keys: new Set() });
      theirs.get(k)!.keys.add(o.measure_key);
    }
    const out: { measureKey: string; roleKey: string }[] = [];
    for (const o of own) {
      const mine = colsOf(def, new Set([o.measureKey]));
      for (const t of theirs.values()) {
        if (opts.against === undefined && t.roleKey !== o.roleKey) continue; // the PUT knows no reader: the same role; a read compares against every role the reader holds
        if ([...colsOf(t.def, t.keys)].some((c) => mine.has(c))) {
          out.push({ measureKey: o.measureKey, roleKey: o.roleKey });
          break;
        }
      }
    }
    return out;
  }

  /** The Access tab's coverage reasons for one role: the table facts, minus hidden columns the role's overrides cover. */
  async #coverageOf(tx: Transaction<DB>, ctx: TenantContext, reportId: string, roleKey: string, def: ResolvedDefinition, metas: Map<string, TableMeta>): Promise<string[]> {
    const f = await this.#facts(tx, ctx, { kind: 'user', userId: null, roles: [roleKey], attributes: {} }, def, metas);
    if (f.tables.some((t) => t.canView && t.hiddenRead.length > 0) && (await this.#cover(tx, ctx, reportId, def, f.levels, f.masked, f.keyOf, [roleKey])).ok) {
      return coverageReasons(f.tables.map((t) => ({ ...t, hiddenRead: [] })));
    }
    return coverageReasons(f.tables);
  }

  async #grantedActions(tx: Transaction<DB>, ctx: TenantContext, reportId: string, roles: readonly string[]): Promise<string[]> {
    const r = await sql<{ actions: string[] }>`
      select actions from public.report_access
       where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${reportId}::uuid and role_key = any(${[...roles]}::text[])`.execute(tx);
    return r.rows.flatMap((x) => x.actions);
  }

  /** `manage_reports` (the route). Grants, the stored (inert) overrides, and per granted role whether it can read the report. */
  get(ctx: TenantContext, id: string): Promise<ReportAccessDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.assertEnabled(tx, ctx);
      const row = await this.#row(tx, ctx, id);
      const grants = (
        await sql<{ role_key: string; actions: string[] }>`
          select role_key, actions from public.report_access where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid order by role_key`.execute(tx)
      ).rows;
      const stored = (row.live_definition ?? row.definition) as unknown as ResolvedDefinition;
      const metas = await this.#metas(tx, ctx, stored);
      const coverage: ReportAccessDTO['coverage'] = [];
      for (const g of grants) {
        const reasons = await this.#coverageOf(tx, ctx, id, g.role_key, stored, metas);
        coverage.push({ roleKey: g.role_key, ok: reasons.length === 0, reasons });
      }
      return {
        grants: grants.map((g) => ({ roleKey: g.role_key, actions: g.actions.filter((a): a is 'view' | 'export' => a === 'view' || a === 'export') })),
        overrides: (
          await sql<{ measure_key: string; role_key: string; k_min: number | null }>`
            select measure_key, role_key, k_min from public.report_measure_overrides where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid order by measure_key, role_key`.execute(tx)
        ).rows.map((o) => ({ measureKey: o.measure_key, roleKey: o.role_key, kMin: o.k_min })),
        coverage,
      };
    });
  }

  /** `manage_reports` (the route) + `manage_access`. Replaces the grants; replaces the overrides only when `overrides` is sent (omitted = no change; stored, inert for now); 422 `unknown_role`, `unknown_measure`, `override_aggregate`, `override_floor`. */
  async put(ctx: TenantContext, id: string, req: ReportAccessPutRequest): Promise<ReportAccessDTO> {
    await this.db.withTenant(ctx, async (tx) => {
      await this.assertEnabled(tx, ctx);
      await this.permissions.require(ctx, 'manage_access', tx);
      await this.putInTx(tx, ctx, id, req);
    });
    return this.get(ctx, id);
  }

  /**
   * Transaction-composable `put`: NO permission check (the public `put` checks `manage_access`, and the route `manage_reports`; a caller of
   * this helper must have checked both). This helper has no membership check, so a system actor is not refused here. The reports flag is still checked (404). Lock order: the report's advisory
   * lock `report:<id>`, then the `reports` row (`for update`, parent), both before the overrides, the grants or the roles are read; the `report_access` and override rows follow
   * under it. When the overrides change, the rebuilds are queued on the job queue IN this transaction (they commit or roll back with it), so
   * there is no post-commit work to return today: `post` is empty and exists for the shared shape.
   */
  async putInTx(tx: Transaction<DB>, ctx: TenantContext, id: string, req: ReportAccessPutRequest): Promise<{ post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    await lockReport(tx, id); // the report's advisory lock first (the build swap and the delete take it before the row), then the row
    await this.assertEnabled(tx, ctx);
    const rep = await this.#row(tx, ctx, id, true); // the report row first: closes the race with a definition PUT reading "has overrides?"
    const overrides = req.overrides; // omitted means no change; an array replaces the stored set
    const keys = [...new Set([...req.grants.map((g) => g.roleKey), ...(overrides ?? []).map((o) => o.roleKey)])];
    const known = new Set(
      (await sql<{ key: string }>`select key from public.workspace_roles where workspace_id = ${ctx.workspaceId}::uuid and key = any(${keys}::text[])`.execute(tx)).rows.map((r) => r.key),
    );
    const unknown = keys.filter((k) => !known.has(k) && k !== 'member' && k !== 'admin');
    if (unknown.length > 0) throw new PlatformError('unknown_role', 'Unknown role.', { roles: unknown });
    if (overrides !== undefined) await this.#putOverrides(tx, ctx, id, rep, overrides);
    await sql`delete from public.report_access where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid`.execute(tx);
    const merged = new Map<string, Set<string>>();
    for (const g of req.grants) merged.set(g.roleKey, new Set([...(merged.get(g.roleKey) ?? []), ...g.actions]));
    for (const [roleKey, actions] of merged) {
      if (actions.size === 0) continue;
      await sql`insert into public.report_access (workspace_id, report_id, role_key, actions) values (${ctx.workspaceId}::uuid, ${id}::uuid, ${roleKey}, ${[...actions].sort()}::text[])`.execute(tx);
    }
    await this.audit.write(tx, ctx, { action: 'report.access', targetType: 'report', targetId: id, data: { roles: [...merged.keys()].sort(), grants: merged.size } });
    return { post: [] };
  }

  /** Replace the stored overrides with `overrides` (validated; the floor only for new or changed rows) and audit each change. */
  async #putOverrides(tx: Transaction<DB>, ctx: TenantContext, id: string, rep: ReportRow, overrides: readonly OverrideInput[]): Promise<void> {
    const stored = (rep.live_definition ?? rep.definition) as unknown as ResolvedDefinition;
    const before = (await sql<{ measure_key: string; role_key: string; k_min: number | null }>`select measure_key, role_key, k_min from public.report_measure_overrides where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid`.execute(tx)).rows;
    const was = new Map(before.map((b) => [`${b.measure_key}/${b.role_key}`, b.k_min]));
    const floor = (await sql<{ f: number | null }>`select (settings #>> '{reports,kMinFloor}')::int as f from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0]?.f ?? REPORT_LIMITS.kMinFloor;
    // B2: adding an override, or removing the last one, would let a definition edit slip past the guard (strip, edit, re-add)
    if ((overrides.some((o) => !was.has(`${o.measureKey}/${o.roleKey}`)) || (before.length > 0 && overrides.length === 0)) && !(await this.readsEveryColumn(tx, ctx, rep))) {
      throw new PlatformError('forbidden', 'Only an owner, an admin or someone who can read every column this report uses may add or remove its small-group overrides.', { reason: 'definition_changed_overridden' });
    }
    const bad = overrideProblems(stored.measures, overrides, this.#bypass(ctx.actor), was, floor, stored.dimensions);
    if (bad.length > 0) {
      if (bad.some((b) => b.code === 'override_floor')) {
        throw new PlatformError('forbidden', `Only an owner or admin may set a minimum group size below ${floor} or turn blanking off.`, { problems: bad });
      }
      throw new PlatformError('validation_failed', 'Some overrides are not allowed.', { problems: bad });
    }
    // one overridden report per (table, column, role) (design note §3.2): two would let a reader subtract one's shown cell from the other's total
    const clash = await this.#columnClash(tx, ctx, id, stored, overrides);
    if (clash.length > 0) {
      throw new PlatformError('validation_failed', 'Another report already has an override over the same column for this role.', {
        problems: clash.map((c) => ({ code: 'override_source_conflict', measureKey: c.measureKey, roleKey: c.roleKey })),
      });
    }
    // keep the row (and its `created_by`) of an override that is unchanged; only new rows take the caller, changed rows update `k_min`
    const keepKeys = overrides.map((o) => JSON.stringify([o.measureKey, o.roleKey]));
    for (const b of before) {
      if (!keepKeys.includes(JSON.stringify([b.measure_key, b.role_key]))) {
        await sql`delete from public.report_measure_overrides where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid and measure_key = ${b.measure_key} and role_key = ${b.role_key}`.execute(tx);
      }
    }
    for (const o of overrides) {
      const k = `${o.measureKey}/${o.roleKey}`;
      if (!was.has(k)) {
        await sql`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values (${ctx.workspaceId}::uuid, ${id}::uuid, ${o.measureKey}, ${o.roleKey}, ${o.kMin}, ${ctx.actor.userId}::uuid)`.execute(tx);
      } else if (was.get(k) !== o.kMin) {
        await sql`update public.report_measure_overrides set k_min = ${o.kMin} where workspace_id = ${ctx.workspaceId}::uuid and report_id = ${id}::uuid and measure_key = ${o.measureKey} and role_key = ${o.roleKey}`.execute(tx);
      }
    }
    const lowered = (k: number | null) => k === null || k < floor;
    const idOf = (o: OverrideInput) => `${o.measureKey}/${o.roleKey}`;
    const changes: { change: 'added' | 'changed' | 'removed'; measureKey: string; roleKey: string; kMin: number | null; was: number | null; lowered: boolean }[] = [];
    for (const o of overrides) {
      const prior = was.get(idOf(o));
      if (!was.has(idOf(o))) changes.push({ change: 'added', measureKey: o.measureKey, roleKey: o.roleKey, kMin: o.kMin, was: null, lowered: lowered(o.kMin) });
      else if (prior !== o.kMin) changes.push({ change: 'changed', measureKey: o.measureKey, roleKey: o.roleKey, kMin: o.kMin, was: prior ?? null, lowered: lowered(o.kMin) });
    }
    const keep = new Set(overrides.map(idOf));
    for (const b of before) {
      if (keep.has(`${b.measure_key}/${b.role_key}`)) continue;
      changes.push({ change: 'removed', measureKey: b.measure_key, roleKey: b.role_key, kMin: null, was: b.k_min, lowered: false });
    }
    for (const c of changes) {
      // a lowered or null override is its own action (design note §8)
      await this.audit.write(tx, ctx, { action: c.lowered ? 'report.hidden_override.lowered' : 'report.hidden_override', targetType: 'report', targetId: id, data: { reportId: id, ...c } });
    }
    // the built view carries the old k: rebuild it now (a k reader is refused until the swap)
    if (changes.length > 0) await queueOverrideRebuilds(tx, this.jobs, ctx.workspaceId, ctx.actor.userId, id);
  }

  /** Every report the caller may read now (the same checks as a read, so a 403 or a 409 report is not listed). */
  myReports(ctx: TenantContext): Promise<MyReportItem[]> {
    return this.db.withTenant(ctx, async (tx) => {
      try {
        await this.assertEnabled(tx, ctx);
      } catch (e) {
        if (e instanceof PlatformError && e.code === 'not_found') return [];
        throw e;
      }
      const rows = await tx.selectFrom('reports').select(['id', 'name', 'key', 'live_definition', 'last_refresh_at', 'next_refresh_at', 'status']).where('workspace_id', '=', ctx.workspaceId).where('deleted_at', 'is', null).orderBy(sql`lower(name)`).orderBy('id').execute();
      const out: MyReportItem[] = [];
      for (const r of rows) {
        if (r.live_definition === null) continue;
        try {
          const a = await this.authorize(tx, ctx, r.id);
          out.push({
            id: r.id,
            key: r.key,
            name: r.name,
            refreshedAt: r.last_refresh_at ? new Date(r.last_refresh_at).toISOString() : null,
            nextRefreshAt: r.next_refresh_at ? new Date(r.next_refresh_at).toISOString() : null,
            failed: r.status === 'failed',
            dimensions: a.def.dimensions.map((d) => ({ key: d.key, label: d.label })),
          });
        } catch (e) {
          if (!(e instanceof PlatformError)) throw e;
        }
      }
      return out;
    });
  }
}
