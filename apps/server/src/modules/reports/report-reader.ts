import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type AccessLevel,
  type ColumnDTO,
  type ColumnType,
  decodeFilters,
  decodeSorts,
  type FilterItem,
  flattenClauses,
  isFilterGroup,
  LIMITS,
  REPORT_LIMITS,
  type ReportCaveat,
  type ReportColumnDTO,
  type ReportRowsParams,
  type ReportRowsResult,
  type SortSpec,
  type TableMeta,
} from '@wb/types';
import { sql, type Expression, type RawBuilder, type SqlBool, type Transaction } from 'kysely';
import type { Response } from 'express';
import { predicateSql } from '../../common/access/predicate';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { behaviourOf, castFor, dateText, isSortable, timestamptzIso, type CompareFamily } from '../rows/query/column-behaviour';
import { csvCell, csvLine, csvText } from '../rows/query/csv';
import { EXPORT_BATCH, streamCsv } from '../rows/query/export';
import { compileFilters } from '../rows/query/filter-compiler';
import { validateClauses } from '../rows/query/params';
import { keepReplicaEligible, readTx } from '../rows/query/read-route';
import { WorkspaceSchemas } from '../tables/workspace-schemas';
import { writeAuditEntry } from '../workspace/audit.service';
import type { ResolvedDefinition } from './definition';
import { type Authorized, ReportAccessService } from './report-access';
import { isRollupable, rollupParts } from './report-rollup';
import { builtMismatch, overriddenTag } from './report-overrides';
import { reportObjects } from './report-sql';

// ReportReader (Track AN Task 24, spec §9.3): rows and CSV over the wrapper view `r_<key>__v`. A `groupBy` rolls the built
// rows up exactly (CE-L4, report-rollup.ts); a `cell` lists the built rows behind one rollup group. Facets are not
// implemented. A report is read through the view only: the tenant wall is the view's, the
// reader's access is `ReportAccessService.authorize` (§8.1), and the columns are those of the BUILT definition.

const EXPORT_ACTION = 'export.report';
const EXACT_TOTAL_MAX = 100_000;

/** A column of the report as the reader sees it: its API shape plus the SQL facts of its matview column. */
export interface PlanColumn {
  dto: ReportColumnDTO;
  /** The compare family of the matview column (decides the cast and the value expression). */
  family: CompareFamily;
  /** A source-typed stand-in used by `compileFilters` (dimensions only). */
  synthetic: ColumnDTO & { physicalName: string };
}

export interface ReadPlan {
  columns: PlanColumn[];
  byKey: Map<string, PlanColumn>;
  caveats: ReportCaveat[];
}

const synth = (key: string, label: string, type: ColumnType, options: Record<string, unknown> = {}): ColumnDTO & { physicalName: string } =>
  ({
    id: key, tableId: '', key, label, type, position: 0, required: false, unique: false, defaultValue: null, options, rules: {}, width: null, hidden: false,
    isSystem: false, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: null, calc: null, calcStatus: null,
    calcHiddenOverride: false, physicalName: key,
  }) as unknown as ColumnDTO & { physicalName: string };

/** The type (and options) of a reference of the built definition: a source or join column, `id`, or `state.*`. */
function refColumn(def: ResolvedDefinition, metas: ReadonlyMap<string, TableMeta>, ref: string): { type: ColumnType; options: Record<string, unknown> } {
  if (ref === 'id') return { type: 'text', options: {} };
  if (ref === 'state.key') return { type: 'text', options: {} };
  if (ref === 'state.day') return { type: 'date', options: {} };
  if (ref === 'state.seconds') return { type: 'number', options: {} };
  const dot = ref.indexOf('.');
  const tableId = dot < 0 ? def.source.tableId : def.joins.find((j) => j.as === ref.slice(0, dot))?.tableId;
  const colId = dot < 0 ? ref : ref.slice(dot + 1);
  const col = tableId ? [...(metas.get(tableId)?.columnsByKey.values() ?? [])].find((c) => c.id === colId) : undefined;
  if (!col) throw new PlatformError('report_not_ready', 'The report no longer matches its tables; rebuild it.', { reason: 'unknown_column' });
  return { type: col.type as ColumnType, options: col.options as Record<string, unknown> };
}

/** The columns of a built report, with types resolved from the tables' metadata. Pure. */
export function readPlan(def: ResolvedDefinition, metas: ReadonlyMap<string, TableMeta>): ReadPlan {
  const columns: PlanColumn[] = [];
  for (const d of def.dimensions) {
    const src = refColumn(def, metas, d.ref);
    const type: ColumnType = d.bucket ? 'date' : src.type;
    const synthetic = synth(d.key, d.label, type, d.bucket ? {} : src.options);
    columns.push({ dto: { key: d.key, label: d.label, kind: 'dimension', type, bucket: d.bucket ?? null, fn: null, unit: null }, family: behaviourOf(synthetic).storage.compare, synthetic });
  }
  for (const m of def.measures) {
    const src = 'ref' in m && m.ref ? refColumn(def, metas, m.ref) : null;
    const type: ColumnType = (m.fn === 'min' || m.fn === 'max') && src ? src.type : 'number';
    const unit = m.fn === 'percent' ? 'percent' : src?.type === 'currency' && (m.fn === 'sum' || m.fn === 'avg' || m.fn === 'min' || m.fn === 'max') ? 'currency' : 'ref' in m && m.ref === 'state.seconds' && 'divideBy' in m && m.divideBy === 3600 ? 'hours' : null;
    const synthetic = synth(m.key, m.label, type);
    columns.push({ dto: { key: m.key, label: m.label, kind: 'measure', type, bucket: null, fn: m.fn, unit, rollupable: isRollupable(m) }, family: behaviourOf(synthetic).storage.compare, synthetic });
  }
  // a state_time report takes every dimension that is not `state.*` from the source row as it is now (§5.4)
  const caveats: ReportCaveat[] =
    def.source.kind === 'state_time'
      ? def.dimensions.filter((d) => !d.ref.startsWith('state.')).map((d) => ({ kind: 'current_value' as const, dimension: d.key, message: `"${d.label}" is the value now, not the value when the time was spent.` }))
      : [];
  return { columns, byKey: new Map(columns.map((c) => [c.dto.key, c])), caveats };
}

const MAX_GROUP_BY = REPORT_LIMITS.maxDimensions; // a report has at most 8 dimensions; its saved pivot may group by all of them

/** The plan of a rollup: the grouped dimensions (in the order asked) and every measure. Pure. */
export function rollupPlan(plan: ReadPlan, raw: string): ReadPlan {
  const keys = raw === '' ? [] : raw.split(',').map((k) => k.trim()); // '' = no grouping: one row, the total of the report
  const bad = (message: string, extra: Record<string, unknown> = {}): never => {
    throw new PlatformError('invalid_filter', message, { reason: 'bad_group_by', ...extra });
  };
  if (keys.length > MAX_GROUP_BY || keys.some((k) => k === '')) bad(`groupBy takes at most ${MAX_GROUP_BY} dimension keys`);
  if (new Set(keys).size !== keys.length) bad('groupBy names a dimension twice');
  const dims = keys.map((k) => {
    const col = plan.byKey.get(k);
    if (!col) throw new PlatformError('unknown_column', `Unknown column: ${k}`, { column: k });
    if (col.dto.kind !== 'dimension') return bad(`${k} is a measure; group by a dimension`, { column: k });
    return col;
  });
  const columns = [...dims, ...plan.columns.filter((c) => c.dto.kind === 'measure')];
  return { columns, byKey: new Map(columns.map((c) => [c.dto.key, c])), caveats: plan.caveats.filter((c) => keys.includes(c.dimension)) };
}

/** `{ dimension: value | null }` as a base64url string: the `cell` param of a drill-down. */
export const encodeCell = (cell: Record<string, KeyValue>): string => Buffer.from(JSON.stringify(cell)).toString('base64url');

/** `YYYY-MM-DD` naming a real day (2026-02-30 is not: Date rolls it over, Postgres refuses it). */
function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** Whether a cell value can be cast to the column's family (the cell comes from a client, so the cast must not be what rejects it). */
function cellValueFits(family: CompareFamily, v: string | boolean): boolean {
  if (family === 'boolean') return typeof v === 'boolean';
  if (typeof v !== 'string') return false;
  if (family === 'numeric') return /^-?\d{1,30}(\.\d{1,30})?$/.test(v);
  if (family === 'date') return isCalendarDate(v);
  if (family === 'timestamptz') {
    const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d{1,6})?(Z|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)$/.exec(v);
    return !!m && isCalendarDate(m[1]!);
  }
  if (family === 'uuid') return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  return true; // text, text_ci, text_array (compared as its text) and the rest are compared as text
}

/** The exact predicate of a `cell` over the dimensions of the plan (null matches NULL only). Throws `invalid_filter` on a bad cell. */
export function cellPredicate(raw: string, plan: ReadPlan): Expression<SqlBool> {
  const bad = (): never => {
    throw new PlatformError('invalid_filter', 'Invalid cell', { reason: 'bad_cell' });
  };
  let o: unknown;
  try {
    o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return bad();
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return bad();
  const entries = Object.entries(o as Record<string, unknown>);
  if (entries.length > plan.columns.length) return bad();
  if (entries.length === 0) return sql<SqlBool>`true`; // the cell of a total: every built row
  const terms = entries.map(([k, v]): Expression<SqlBool> => {
    const col = plan.byKey.get(k);
    if (!col || col.dto.kind !== 'dimension' || !(v === null || typeof v === 'string' || typeof v === 'boolean')) return bad();
    if (v !== null && !cellValueFits(col.family, v)) return bad(); // a mistyped value is a 422, never a database cast error
    if (v === null) return sql<SqlBool>`${ref(col)} is null`;
    // an array dimension's cell is the array's text (what the page emitted), so it is compared as text: no array-literal cast to fail
    return col.family === 'text_array' ? sql<SqlBool>`${ref(col)}::text = ${sql.val(v)}` : sql<SqlBool>`${ref(col)} = ${sql.val(v)}${castOf(col)}`;
  });
  return sql<SqlBool>`(${sql.join(terms, sql` and `)})`;
}

/** A synthetic `TableMeta` over the dimension columns (the matview's column names), for `compileFilters`. */
export const filterMeta = (plan: ReadPlan): TableMeta =>
  ({ columnsByKey: new Map(plan.columns.filter((c) => c.dto.kind === 'dimension').map((c) => [c.dto.key, c.synthetic])) }) as unknown as TableMeta;

/** Filters over dimension keys: decoded, checked against the dimensions (a measure or unknown key is `unknown_column`), compiled. */
export function parseReportFilters(raw: string | undefined, plan: ReadPlan, tz: string, now: Date): Expression<SqlBool> {
  let items: FilterItem[];
  try {
    items = decodeFilters(raw ?? '');
  } catch {
    throw new PlatformError('invalid_filter', 'Invalid filters');
  }
  const meta = filterMeta(plan);
  const levels: Record<string, AccessLevel> = Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, 'edit' as const]));
  validateClauses(meta, items, levels);
  return compileFilters(meta, items, { tz, now });
}

export interface OrderKey {
  col: PlanColumn;
  dir: 'asc' | 'desc';
}

/**
 * The sort list (≤ 3 keys over dimensions and measures, default: the dimensions in order) followed by the dimension tuple as
 * the tiebreak (unique through `r_<key>__u`, so a page boundary is exact). Pure.
 */
export function orderKeys(rawSort: string | undefined, plan: ReadPlan): OrderKey[] {
  let sorts: SortSpec[] = [];
  if (rawSort !== undefined) {
    try {
      sorts = decodeSorts(rawSort);
    } catch {
      throw new PlatformError('invalid_filter', 'Invalid sort');
    }
  }
  if (sorts.length > LIMITS.maxSortKeys) throw new PlatformError('invalid_filter', `At most ${LIMITS.maxSortKeys} sort keys`);
  const keys: OrderKey[] = sorts.map((s) => {
    const col = plan.byKey.get(s.column);
    if (!col) throw new PlatformError('unknown_column', `Unknown column: ${s.column}`, { column: s.column });
    if (!isSortable(behaviourOf(col.synthetic))) throw new PlatformError('invalid_filter', `Cannot sort by ${s.column}`, { column: s.column });
    return { col, dir: s.dir };
  });
  for (const c of plan.columns) if (c.dto.kind === 'dimension' && !keys.some((k) => k.col === c)) keys.push({ col: c, dir: 'asc' });
  return keys;
}

type KeyValue = string | boolean | null;

const signature = (keys: readonly OrderKey[]): string => keys.map((k) => `${k.col.dto.key}:${k.dir}`).join(',');
/** The build a page was read from (a digest of the live definition hash and refresh time, so the cursor never carries the raw hash): a k reader's cursor carries it, so pages never mix two blanking patterns. */
export const buildIdOf = (row: { live_hash: string | null; last_refresh_at: Date | string | null }): string =>
  createHash('sha256').update(`${row.live_hash ?? ''}@${row.last_refresh_at == null ? '' : new Date(row.last_refresh_at).getTime()}`).digest('base64url').slice(0, 16);
export const encodeReportCursor = (values: readonly KeyValue[], keys: readonly OrderKey[], build?: string): string =>
  Buffer.from(JSON.stringify({ v: values, s: signature(keys), ...(build === undefined ? {} : { b: build }) })).toString('base64url');

/** The values of a cursor issued for exactly these keys, or 422-class `invalid_cursor`. */
export function decodeReportCursor(raw: string, keys: readonly OrderKey[], build?: string): KeyValue[] {
  const bad = (): never => {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  };
  let o: unknown;
  try {
    o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return bad();
  }
  const { v, s, b } = (o ?? {}) as { v?: unknown; s?: unknown; b?: unknown };
  if (s !== signature(keys) || !Array.isArray(v) || v.length !== keys.length) return bad();
  if (!v.every((x) => x === null || typeof x === 'string' || typeof x === 'boolean')) return bad();
  // a k reader's cursor is pinned to the build it was issued from (a cursor without one, or from another build, is not accepted)
  if (build !== undefined && b !== build) throw new PlatformError('report_rebuilt', 'The report was rebuilt since this page was read; start again from the first page.', {});
  return v as KeyValue[];
}

const ref = (c: PlanColumn): RawBuilder<unknown> => sql.ref(`r.${c.dto.key}`);
/** The value of a column as text (a boolean as itself, dates as ISO): what the page shows and what a cursor carries. */
const valueExpr = (c: PlanColumn): RawBuilder<unknown> =>
  c.family === 'date' ? dateText(ref(c)) : c.family === 'timestamptz' ? timestamptzIso(ref(c)) : c.family === 'boolean' ? ref(c) : sql`${ref(c)}::text`;
const castOf = (c: PlanColumn): RawBuilder<unknown> => sql.raw(c.family === 'numeric' ? '::numeric' : castFor(c.family) || '::text');

/**
 * "After the cursor" for keys that all sort nulls last: `GT_1 or (EQ_1 and GT_2) or …`, with a NULL cursor value dropping its
 * GT (nothing sorts after NULL). A row-value comparison cannot mix directions or see NULLs, so it is not used. Pure SQL builder.
 */
export function afterPredicate(keys: readonly OrderKey[], values: readonly KeyValue[]): Expression<SqlBool> {
  const eq = (i: number): Expression<SqlBool> => (values[i] === null ? sql<SqlBool>`${ref(keys[i]!.col)} is null` : sql<SqlBool>`${ref(keys[i]!.col)} = ${sql.val(values[i])}${castOf(keys[i]!.col)}`);
  const terms: Expression<SqlBool>[] = [];
  for (let i = 0; i < keys.length; i++) {
    if (values[i] !== null) {
      const op = sql.raw(keys[i]!.dir === 'asc' ? '>' : '<');
      const gt = sql<SqlBool>`(${ref(keys[i]!.col)} ${op} ${sql.val(values[i])}${castOf(keys[i]!.col)} or ${ref(keys[i]!.col)} is null)`;
      terms.push(sql<SqlBool>`(${sql.join([...Array.from({ length: i }, (_, j) => eq(j)), gt], sql` and `)})`);
    }
  }
  return terms.length === 0 ? sql<SqlBool>`false` : sql<SqlBool>`(${sql.join(terms, sql` or `)})`;
}

/** A measure comes back from pg as numeric text (a number for the page); other values as they are. */
const shape = (c: PlanColumn, v: unknown, exact: boolean): unknown => (!exact && c.family === 'numeric' && typeof v === 'string' ? Number(v) : v);

export interface ReadCtx {
  auth: Authorized;
  plan: ReadPlan;
  view: string;
  matview: string;
  schema: string;
  tz: string;
  now: Date;
  where: Expression<SqlBool>;
  keys: OrderKey[];
  /** A rollup: the view's rows grouped by these dimensions (the plan and keys are then the rollup's). */
  rollup: { groupBy: string[]; def: ResolvedDefinition } | null;
  /** k_min: the k the reader's small groups are blanked at (the view is read through `blankedSource`); null = no blanking. */
  blank: number | null;
}

interface Page {
  rows: Record<string, unknown>[];
  next: string | null;
  keyRows: KeyValue[][];
  drills?: string[];
  /** With `guard`: how many groups the rollup has (up to the cap + 1), counted in the page's own statement. */
  groups?: number;
  /** With blanking: the measure keys blanked in each row (parallel to `rows`). */
  suppressed?: string[][];
}

/**
 * The view as a k reader sees it (k_min design note §3): every measure of a group is NULL when the group has fewer than k distinct
 * subjects (`__ns`, recomputed here against the CURRENT k) or the build flagged it (`__blank`, which also covers a measure whose
 * own contributors are fewer than k). Sort keys, the cursor and the page all read this, never the raw column, so the order of a
 * blanked group reveals nothing; `__sup` marks the blanked rows.
 */
function blankedSource(c: ReadCtx): RawBuilder<unknown> {
  const small = sql`(v."__blank" or v."__ns" < ${sql.lit(c.blank)})`;
  const cols = c.plan.columns.map((col) => (col.dto.kind === 'measure' ? sql`case when ${small} then null else v.${sql.id(col.dto.key)} end as ${sql.id(col.dto.key)}` : sql`v.${sql.id(col.dto.key)} as ${sql.id(col.dto.key)}`));
  return sql`(select ${sql.join(cols)}, ${small} as "__sup" from ${sql.raw(c.view)} v)`;
}

/** What a page reads: the view itself, or the view grouped (filters and cell apply inside, before the grouping). */
function pageFrom(c: ReadCtx): RawBuilder<unknown> {
  if (c.blank !== null && !c.rollup) return blankedSource(c);
  if (!c.rollup) return sql.raw(c.view);
  const parts = rollupParts(c.rollup.def, c.rollup.groupBy);
  return sql`(select ${sql.raw(parts.select)} from ${sql.raw(c.view)} r where ${c.where} ${sql.raw(parts.group ? `group by ${parts.group}` : '')})`;
}

/**
 * The statement of one page. With `guard` (a rollup only) the grouped rows are computed ONCE, in a materialized CTE capped at
 * `rollupMaxGroups + 1`, and both the group count (`__groups`) and the page read it, so the view is not aggregated a second
 * time to count its groups. The page is left-joined to the count so an empty page still answers one row (`__p` is null).
 */
export function pageQuery(c: ReadCtx, limit: number, after: KeyValue[] | null, guard = false): RawBuilder<Record<string, unknown>> {
  const selects = sql.join([
    ...c.plan.columns.map((col) => sql`${valueExpr(col)} as ${sql.id(col.dto.key)}`),
    ...c.keys.map((k, i) => sql`${valueExpr(k.col)} as ${sql.id(`__k${i}`)}`),
    ...(c.blank !== null && !c.rollup ? [sql`r."__sup" as "__sup"`] : []),
  ]);
  const where = after ? sql<SqlBool>`(${c.rollup ? sql`true` : c.where} and ${afterPredicate(c.keys, after)})` : c.rollup ? sql<SqlBool>`true` : c.where;
  const order = c.keys.length ? sql`order by ${sql.join(c.keys.map((k) => sql`${ref(k.col)} ${sql.raw(k.dir)} nulls last`))}` : sql``;
  if (guard && c.rollup) {
    // the page's own ORDER BY sits in a subquery, whose order a join does not preserve: the sort keys are also returned as
    // `__o{i}` (the raw column, so numbers sort as numbers) and the OUTER query orders by them
    const raw = sql.join(c.keys.map((k, i) => sql`${ref(k.col)} as ${sql.id(`__o${i}`)}`));
    const outer = c.keys.length ? sql`order by ${sql.join(c.keys.map((k, i) => sql`p.${sql.id(`__o${i}`)} ${sql.raw(k.dir)} nulls last`))}` : sql``;
    return sql<Record<string, unknown>>`with g as materialized (select * from ${pageFrom(c)} r limit ${sql.lit(REPORT_LIMITS.rollupMaxGroups + 1)})
      select p.*, n.groups as __groups from (select count(*) as groups from g) n
      left join lateral (select ${selects}${c.keys.length ? sql`, ${raw}` : sql``}, 1 as __p from g r where ${where} ${order} limit ${sql.lit(limit + 1)}) p on true
      ${outer}`;
  }
  return sql<Record<string, unknown>>`select ${selects} from ${pageFrom(c)} r where ${where} ${order} limit ${sql.lit(limit + 1)}`;
}

/** `groupBy` names exactly the built dimensions (any order): the saved pivot at the built grain, which regroups nothing. */
export function isBuiltGrain(groupBy: string, def: ResolvedDefinition): boolean {
  const keys = groupBy === '' ? [] : groupBy.split(',').map((k) => k.trim());
  return keys.length === def.dimensions.length && new Set(keys).size === keys.length && def.dimensions.every((d) => keys.includes(d.key));
}

/**
 * A k reader (k_min design note §3.1, §3.2) reads only the saved view: no regrouping, no filters, no drill-down, and the saved
 * pivot must be the built grain. Anything else could be compared with another request to recover a blanked group.
 */
export function assertFixedView(p: ReportRowsParams, def: ResolvedDefinition): void {
  const refuse = (reason: string): never => {
    throw new PlatformError('k_min_fixed_view', 'This report is shown as saved for your role: you cannot regroup, filter or drill into it.', { reason });
  };
  if (p.groupBy !== undefined && !isBuiltGrain(p.groupBy, def)) refuse('group_by');
  if (p.cell !== undefined) {
    // a drill-down is allowed only into one built row (the cell names every built dimension); a coarser cell lists several groups
    let named: string[] | null = null;
    try {
      const o: unknown = JSON.parse(Buffer.from(p.cell, 'base64url').toString('utf8'));
      if (o !== null && typeof o === 'object' && !Array.isArray(o)) named = Object.keys(o);
    } catch {
      named = null; // cellPredicate answers a malformed cell
    }
    if (named !== null && !(named.length === def.dimensions.length && def.dimensions.every((d) => named!.includes(d.key)))) refuse('cell_partial');
  }
  if (p.filters !== undefined && p.filters !== '') {
    let n = 0;
    try {
      n = decodeFilters(p.filters).length;
    } catch {
      n = 1;
    }
    if (n > 0) refuse('filters');
  }
  const pivot = def.display?.groupBy;
  if (pivot !== undefined && pivot.length > 0 && !(pivot.length === def.dimensions.length && def.dimensions.every((d) => pivot.includes(d.key)))) refuse('pivot_coarser_than_build');
}

/**
 * The built view must carry the k_min columns and have been built at the k now in force (an override or the workspace floor
 * changed since the build otherwise): fail closed with `hidden_column` until the report is rebuilt (design note §11.1).
 */
async function assertBuiltAt(tx: Transaction<DB>, workspaceId: string, reportId: string, k: number, keys: readonly string[]): Promise<void> {
  if (await builtMismatch(tx, workspaceId, reportId, k, keys)) throw new PlatformError('hidden_column', 'This report must be rebuilt before you can read it.', { reason: 'rebuild_required' });
}

/**
 * A matview that was created `with no data` (or refreshed `with no data`) answers `55000` ("has not been populated") to any
 * read although its row says `ready`: a 409 `report_not_ready` for the caller, like a report that was never built, not a 500.
 */
export function unpopulatedAsNotReady(e: unknown, status: string): PlatformError | null {
  return (e as { code?: unknown } | null)?.code === '55000'
    ? new PlatformError('report_not_ready', 'This report has not been built yet.', { status })
    : null;
}

@Injectable()
export class ReportReader {
  constructor(
    private readonly db: DbService,
    private readonly access: ReportAccessService,
  ) {}

  /** Everything a read needs that is not data: access (primary), the plan, the filters and the sort, all validated before any data is read. */
  async #prepare(ctx: TenantContext, id: string, p: ReportRowsParams, action: 'view' | 'export'): Promise<ReadCtx> {
    if (p.groupBy !== undefined && p.cell !== undefined) throw new PlatformError('invalid_filter', 'cell and groupBy cannot be combined', { reason: 'bad_cell' });
    const now = new Date();
    // authorisation reads the primary (a lagging replica must not answer "is this user still allowed"), but it only reads, so
    // the data read after it may still use a replica
    return keepReplicaEligible('replica-ok', () => this.db.withTenant(ctx, async (tx) => {
      const auth = await this.access.authorize(tx, ctx, id, action);
      if (auth.blank !== null) assertFixedView(p, auth.def); // before anything is parsed: a k reader's regrouping is refused as such
      const schema = await WorkspaceSchemas.of(tx, ctx.workspaceId);
      const tz = (await sql<{ tz: string | null }>`select settings ->> 'timezone' as tz from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0]?.tz ?? 'UTC';
      const full = readPlan(auth.def, auth.metas);
      const groupBy = auth.blank !== null && p.groupBy !== undefined && isBuiltGrain(p.groupBy, auth.def) ? undefined : p.groupBy; // a k reader's built-grain groupBy regroups nothing
      const rolled = groupBy === undefined ? null : rollupPlan(full, groupBy);
      const plan = rolled ?? full;
      const keys = orderKeys(p.sort, plan);
      const o = reportObjects(schema, auth.row.key);
      // a filter or a cell is over the built rows (before grouping), so it may name any dimension, grouped or not
      const filters = parseReportFilters(p.filters, full, tz, now);
      const wanted = p.cell === undefined ? filters : sql<SqlBool>`(${filters} and ${cellPredicate(p.cell, full)})`;
      // SP-CB-11: the reader's row scope, ANDed after every reader-supplied narrowing; the one place all read paths take their `where` from
      const where = auth.scope === null ? wanted : sql<SqlBool>`(${wanted} and ${predicateSql(auth.scope)})`;
      if (auth.blank !== null) await assertBuiltAt(tx, auth.row.workspace_id, auth.row.id, auth.blank, auth.blankKeys);
      const rollup = rolled ? { groupBy: groupBy === '' ? [] : groupBy!.split(',').map((k) => k.trim()), def: auth.def } : null;
      return { auth, plan, view: o.view, matview: o.mv, schema, tz, now, where, keys, rollup, blank: auth.blank };
    }));
  }

  #limit(raw: string | undefined): number {
    if (raw === undefined) return REPORT_LIMITS.pageSizeDefault;
    const n = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : NaN;
    if (!(n >= 1 && n <= REPORT_LIMITS.pageSizeMax)) {
      throw new PlatformError('validation_failed', `limit must be 1–${REPORT_LIMITS.pageSizeMax}`, { issues: [{ path: ['limit'], message: `1–${REPORT_LIMITS.pageSizeMax}` }] });
    }
    return n;
  }

  async #page(tx: Transaction<DB>, c: ReadCtx, limit: number, after: KeyValue[] | null, guard = false): Promise<Page> {
    await sql`select set_config('statement_timeout', ${`${REPORT_LIMITS.readTimeoutMs}ms`}, true)`.execute(tx);
    const { columns } = c.plan;
    const guarded = guard && c.rollup !== null;
    const res = await pageQuery(c, limit, after, guarded).execute(tx).catch((e: unknown) => {
      throw unpopulatedAsNotReady(e, c.auth.row.status) ?? e;
    });
    // a guarded page answers one row even when it is empty (the count row), marked by `__p` on a real row
    const real = guarded ? res.rows.filter((r) => r.__p != null) : res.rows;
    const groups = guarded ? Number(res.rows[0]?.__groups ?? 0) : undefined;
    if (groups !== undefined && groups > REPORT_LIMITS.rollupMaxGroups) {
      throw new PlatformError('invalid_filter', `This rollup has more than ${REPORT_LIMITS.rollupMaxGroups} groups; filter or group by fewer dimensions.`, { reason: 'rollup_too_many_groups' });
    }
    const more = real.length > limit;
    const kept = real.slice(0, limit);
    const keyRows = kept.map((r) => c.keys.map((_k, i) => (r[`__k${i}`] ?? null) as KeyValue));
    return {
      rows: kept.map((r) => Object.fromEntries(columns.map((col) => [col.dto.key, shape(col, r[col.dto.key] ?? null, c.rollup !== null)]))),
      next: more && c.keys.length ? encodeReportCursor(keyRows[keyRows.length - 1]!, c.keys, c.blank !== null ? buildIdOf(c.auth.row) : undefined) : null,
      keyRows,
      ...(c.rollup ? { drills: kept.map((r) => encodeCell(Object.fromEntries(c.rollup!.groupBy.map((k) => [k, (r[k] ?? null) as KeyValue])))) } : {}),
      ...(groups === undefined ? {} : { groups }),
      ...(c.blank !== null ? { suppressed: kept.map((r) => (r.__sup === true ? columns.filter((x) => x.dto.kind === 'measure').map((x) => x.dto.key) : [])) } : {}),
    };
  }

  /**
   * Runs `fn` on a replica and accepts its result only when the same snapshot's `reports` row still equals the authorized
   * one (`live_hash` and `last_refresh_at`), checked AFTER the read: a rebuild swaps both in one commit, so an unchanged
   * row after `fn` means no build committed before the check and `fn` saw the authorized build (a rebuild landing between
   * the read and the check only gives a false mismatch). A lagging replica (the previous build) is retried on the primary,
   * and a primary that no longer matches (rebuilt since authorization) is a 409 `report_not_ready`. No isolation level is
   * needed for this, so READ COMMITTED is enough.
   */
  async readFresh<T>(ctx: TenantContext, id: string, c: ReadCtx, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    const attempt = async (tx: Transaction<DB>): Promise<{ value: T } | null> => {
      const value = await fn(tx);
      const r = (
        await sql<{ live_hash: string | null; last_refresh_at: Date | null }>`
          select live_hash, last_refresh_at from public.reports where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx)
      ).rows[0];
      const t = (d: Date | string | null | undefined): number | null => (d == null ? null : new Date(d).getTime());
      const same = !!r && r.live_hash === c.auth.row.live_hash && t(r.last_refresh_at) === t(c.auth.row.last_refresh_at);
      return same ? { value } : null;
    };
    const onReplica = await readTx(this.db, ctx, 'replica-ok', attempt);
    if (onReplica) return onReplica.value;
    const onPrimary = await this.db.withTenant(ctx, attempt);
    if (onPrimary) return onPrimary.value;
    throw new PlatformError('report_not_ready', 'The report was rebuilt while it was being read; try again.', { status: c.auth.row.status });
  }

  /** @internal Re-runs the full export authorization on the primary (member, grant, tables, hidden columns, status, `export_data`). */
  async reauthorize(ctx: TenantContext, id: string): Promise<Authorized> {
    return keepReplicaEligible('replica-ok', () => this.db.withTenant(ctx, (tx) => this.access.authorize(tx, ctx, id, 'export')));
  }

  /** `GET /v1/reports/:id/rows`. */
  async rows(ctx: TenantContext, id: string, p: ReportRowsParams): Promise<ReportRowsResult> {
    const c = await this.#prepare(ctx, id, p, 'view');
    const limit = this.#limit(p.limit);
    const after = p.after === undefined ? null : decodeReportCursor(p.after, c.keys, c.blank !== null ? buildIdOf(c.auth.row) : undefined);
    const out = await this.readFresh(ctx, id, c, async (tx) => {
      const page = await this.#page(tx, c, limit, after, true);
      // total: exact up to 100,000, else the planner's estimate of the whole view (filters are not applied to it)
      const counted = c.rollup ? page.groups ?? 0 : Number((await sql<{ n: string }>`select count(*) as n from (select 1 from ${sql.raw(c.view)} r where ${c.where} limit ${sql.lit(EXACT_TOTAL_MAX + 1)}) x`.execute(tx)).rows[0]?.n ?? 0);
      let total = counted;
      if (counted > EXACT_TOTAL_MAX) {
        // a scoped reader is told only "more than the cap": the planner's estimate is of the whole view, hidden groups included (SP-CB-11)
        const est = c.auth.scope !== null ? undefined : (await sql<{ n: string }>`select c.reltuples::bigint as n from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = ${c.schema} and c.relname = ${reportObjects(c.schema, c.auth.row.key).names.mv}`.execute(tx)).rows[0]?.n;
        total = Math.max(Number(est ?? 0), EXACT_TOTAL_MAX + 1);
      }
      // refreshedAt comes from this snapshot, so it matches the rows
      const meta = (
        await sql<{ last_refresh_at: Date | null; next_refresh_at: Date | null; status: string }>`
          select last_refresh_at, next_refresh_at, status from public.reports where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx)
      ).rows[0];
      const iso = (d: Date | string | null | undefined): string | null => (d == null ? null : new Date(d).toISOString());
      const next = meta?.next_refresh_at ?? null;
      return {
        columns: c.plan.columns.map((x) => x.dto),
        rows: page.rows,
        nextCursor: page.next,
        total,
        totalIsEstimate: counted > EXACT_TOTAL_MAX,
        truncated: false,
        refreshedAt: iso(meta?.last_refresh_at),
        nextRefreshAt: iso(next),
        stale: next !== null && new Date(next).getTime() < c.now.getTime(),
        failed: meta?.status === 'failed',
        caveats: c.plan.caveats,
        ...(c.rollup ? { rollup: { groupBy: c.rollup.groupBy }, drills: page.drills ?? [] } : {}),
        ...(page.suppressed ? { suppressed: page.suppressed } : {}),
      };
    });
    // design note §5: a drill-down into a blanked group says only that it is too small (no rows)
    await this.#refuseBlankedCell(ctx, id, c, p, out.suppressed);
    return this.#auditRead(ctx, id, c, out);
  }

  /** A k reader's read is audited with counts only (the blanked rows of the page), never a value (design note §8). */
  async #auditRead(ctx: TenantContext, id: string, c: ReadCtx, out: ReportRowsResult): Promise<ReportRowsResult> {
    if (c.blank === null) return out;
    const blanked = (out.suppressed ?? []).filter((x) => x.length > 0).length;
    await this.db.withTenant(ctx, (tx) => writeAuditEntry(tx as never, ctx, { action: 'report.read_overridden', targetType: 'report', targetId: id, data: { reportId: id, k: c.blank, rows: out.rows.length, blankedRows: blanked } }));
    return out;
  }

  /**
   * A drill into one blanked group of a k reader (page or export) is refused with `cell_too_small`, no row. The refusal is
   * audited (counts only, in its own transaction: nothing here is rolled back with the refused read), so probing small groups leaves a trail.
   */
  async #refuseBlankedCell(ctx: TenantContext, id: string, c: ReadCtx, p: ReportRowsParams, suppressed: readonly (readonly string[])[] | undefined): Promise<void> {
    const blanked = (suppressed ?? []).filter((x) => x.length > 0).length;
    if (c.blank === null || p.cell === undefined || blanked === 0) return;
    await this.db.withTenant(ctx, (tx) => writeAuditEntry(tx as never, ctx, { action: 'report.read_overridden', targetType: 'report', targetId: id, data: { reportId: id, k: c.blank, rows: 0, blankedRows: blanked, refused: true } }));
    throw new PlatformError('cell_too_small', 'This group has too few contributors to be shown.', { kMin: c.blank });
  }

  /** `GET /v1/reports/:id/export`: the same columns, filters and order as the page, in batches; `export.report` is audited with counts only. */
  async exportCsv(ctx: TenantContext, id: string, p: ReportRowsParams, res: Response): Promise<void> {
    const c = await this.#prepare(ctx, id, p, 'export');
    const after0 = p.after === undefined ? null : decodeReportCursor(p.after, c.keys, c.blank !== null ? buildIdOf(c.auth.row) : undefined);
    const chunks = this.#chunks(ctx, id, p, c, after0);
    const first = await chunks.next(); // a bad request or an early timeout is a normal error response
    async function* all(): AsyncGenerator<string, void, void> {
      try {
        if (!first.done) yield first.value;
        yield* chunks;
      } finally {
        await chunks.return();
      }
    }
    const day = c.now.toISOString().slice(0, 10).replaceAll('-', '');
    await streamCsv(res, `${c.auth.row.key.replace(/[^A-Za-z0-9_-]/g, '_')}-${day}.csv`, all());
  }

  async *#chunks(ctx: TenantContext, id: string, p: ReportRowsParams, c: ReadCtx, start: KeyValue[] | null): AsyncGenerator<string, void, void> {
    let after = start;
    let sent = 0;
    let blanked = 0;
    let audited = false;
    let head = true;
    const audit = (rows: number, complete: boolean) =>
      this.db.withTenant(ctx, (tx) =>
        writeAuditEntry(tx as never, ctx, {
          action: EXPORT_ACTION,
          targetType: 'report',
          targetId: id,
          // counts only: never a cell or a filter value
          data: { filters: p.filters === undefined ? 0 : countFilters(decodeFilters(p.filters)), sortKeys: p.sort === undefined ? 0 : decodeSorts(p.sort).length, rows, ...(p.groupBy === undefined ? {} : { groupBy: p.groupBy === '' ? 0 : p.groupBy.split(',').length }), ...(p.cell === undefined ? {} : { cell: true }), ...(c.blank === null ? {} : { k: c.blank, blankedRows: blanked }), ...(complete ? {} : { complete: false }) },
        }),
      );
    try {
      for (let batch = 0; ; batch++) {
        // the first batch was authorized by #prepare; every later one re-checks on the primary, so a revoked grant, hidden
        // column or permission stops a long export at the next batch (rows already sent are audited)
        if (batch > 0) {
          const again = await this.reauthorize(ctx, id);
          // an override or the floor changed mid-export: the first batches were cut at another k
          if (again.blank !== c.blank || JSON.stringify(again.scope) !== JSON.stringify(c.auth.scope) || overriddenTag(again.blankKeys) !== overriddenTag(c.auth.blankKeys)) throw new PlatformError('report_not_ready', 'The report access changed while it was being exported; try again.', { status: 'rebuilt' });
        }
        const page = await this.readFresh(ctx, id, c, async (tx) => {
          return this.#page(tx, c, EXPORT_BATCH, after, batch === 0);
        });
        if (batch === 0) await this.#refuseBlankedCell(ctx, id, c, p, page.suppressed);
        let text = head ? csvLine(c.plan.columns.map((x) => csvText(x.dto.label))) : '';
        head = false;
        for (const r of page.rows) text += csvLine(c.plan.columns.map((col) => cell(col, r[col.dto.key])));
        sent += page.rows.length;
        blanked += (page.suppressed ?? []).filter((x) => x.length > 0).length;
        yield text;
        if (page.next === null) break;
        after = page.keyRows[page.keyRows.length - 1]!;
      }
      audited = true;
      await audit(sent, true);
    } finally {
      // rows already handed out are audited even when the export did not finish
      if (!audited && sent > 0) await audit(sent, false).catch(() => undefined);
    }
  }
}

const countFilters = (items: readonly FilterItem[]): number => flattenClauses(items).length + items.filter(isFilterGroup).length;

/** One CSV cell: a measure through `csvCell` (a number), a dimension as free text (so the formula guard applies). */
function cell(col: PlanColumn, v: unknown): string {
  if (v === null || v === undefined) return '';
  if (col.dto.kind === 'measure' && col.family === 'numeric' && typeof v === 'number') return csvCell(col.synthetic, v as never);
  // a rollup measure is an exact decimal string; it is written as it is (a plain number, so no formula guard)
  if (col.dto.kind === 'measure' && col.family === 'numeric' && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return v;
  return csvText(String(v));
}
