import { Injectable } from '@nestjs/common';
import { COLUMN_KEY_RE, isFilterGroup, isUuid, REPORT_LIMITS, ReportBucketEnum, USER_SCHEDULE_TZ, type AccessLevel, type FilterItem, type ReportDimension, type ReportMeasure, type TableMeta } from '@wb/types';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { matviewRelSql, quoteIdent, quoteLiteral } from '../../tables/ddl/physical';
import { behaviourOf, isIntegerStorage, type CompareFamily } from '../../rows/query/column-behaviour';
import { compileFilters } from '../../rows/query/filter-compiler';
import { validateClauses } from '../../rows/query/params';
import type { ResolvedDefinition } from '../definition';
import { overriddenTag } from '../report-overrides';
import { assertSingleStatement, inlineParams } from './inline-params';
import { relativeRangeSql } from './relative-sql';
import { compileStateClause, STATE_ALIAS, STATE_TIME_RELATIONS, stateColumnSql, stateTimeCtes } from './state-time';

// Compiles a ResolvedDefinition (id form, `../definition.ts`; refs are strings, parsed by parseRef) into the one SELECT the report's materialised view is built from (spec §6).
// Every identifier comes from a TableMeta or a fixed alias and goes through quoteIdent; every filter value is inlined by
// inlineParams as a quoted literal; the allow-list below runs over the relations the compiler itself emitted. The
// workspace timezone is never read: buckets and relative dates use USER_SCHEDULE_TZ (§6.3).

export interface CompiledReport {
  selectSql: string;
  dimensionColumns: string[];
  measureColumns: string[];
  helperColumns: string[];
  /** Every relation the SELECT reads, schema-qualified (the allow-list of §6.1 is checked inside `compile`). */
  relations: string[];
  /** The k_min blanking the view is made with (its `__kb` and `__km`); absent when it blanks nothing. The swap stores it in `reports.built_blank`. */
  blanked?: { k: number; keys: string[] };
}

/** Internal form of a ref string (`parseRef`): a column (or `id`) of the relation behind `alias`, or a time-in-state column. `col` is a column id or the literal `id`. */
type ColRef = { alias: RelAlias; col: string } | { state: 'key' | 'day' | 'seconds' };

/** `source` is the SQL alias `r`; the joins are `j1..j5` in `joins` order (whatever alias the definition gave them). */
type RelAlias = 'source' | 'j1' | 'j2' | 'j3' | 'j4' | 'j5';


const PUBLIC_RELATIONS: ReadonlySet<string> = new Set(['"public"."run_history"', '"public"."workflow_runs"', '"public"."states"']);
const IDENT_RE = /^[a-z0-9_]{1,63}$/;
const RELATION_RE = /^"([a-z0-9_]{1,63})"\."([a-z0-9_]{1,63})"$/;

/** Every relation must be in the workspace's data schema (`ws.schema`, supplied by the caller, never taken from a meta) or be one of the three public tables the time-in-state source reads. */
export function assertAllowedRelations(relations: readonly string[], schema: string): void {
  need(IDENT_RE.test(schema), `invalid workspace schema ${JSON.stringify(schema)}`);
  for (const rel of relations) {
    const m = RELATION_RE.exec(rel);
    if (!m || !(m[1] === schema || PUBLIC_RELATIONS.has(rel))) throw new Error(`report compiler: relation ${rel} is not allowed`);
  }
}

// ---- column facts ----

type Column = TableMeta['columnsByKey'] extends Map<string, infer C> ? C : never;

/** What the fn/type rules need to know about a ref; all of it comes from the column type's registered descriptor (`id` is the one hand-made case). */
interface Ref {
  /** `"alias"."physical"`, already quoted. */
  sql: string;
  compare: CompareFamily;
  /** A plain scalar with an equality and ordering (false for file, multi_select, long_text and any type registered like them). */
  orderable: boolean;
  /** Integer storage (auto_number): summable but not averaged. */
  integer: boolean;
  /** Free-text storage (`text_ci`): its empty cell is NULL or '' (see dimensionSql). */
  text: boolean;
  /** The column type name, for messages. */
  type: string;
}

interface Rel {
  meta: TableMeta;
  /** The quoted SQL alias. */
  sql: string;
}

interface Ctx {
  rels: Map<RelAlias, Rel>;
  /** True for a state_time source: the `state.*` refs and filters read the CTE `d`. */
  state: boolean;
  /** The definition's join aliases (`as`) → `j1..j5`; `source` is not in it. */
  aliases: Map<string, RelAlias>;
}

const STATE_COLUMNS: ReadonlySet<string> = new Set(['key', 'day', 'seconds']);

/** A ref string as the resolver emits it: `"<columnId>"`, `"id"`, `"<alias>.<columnId>"`, `"<alias>.id"` or `"state.key|day|seconds"`. */
function parseRef(ref: string, ctx: Ctx): ColRef {
  const dot = ref.indexOf('.');
  if (dot < 0) return { alias: 'source', col: ref };
  const prefix = ref.slice(0, dot);
  const col = ref.slice(dot + 1);
  if (prefix === 'state') {
    need(STATE_COLUMNS.has(col), `unknown state column ${JSON.stringify(col)}`);
    return { state: col as 'key' | 'day' | 'seconds' };
  }
  const alias = ctx.aliases.get(prefix);
  need(!!alias, `unknown alias ${JSON.stringify(prefix)}`);
  return { alias: alias!, col };
}

const SQL_ALIAS: Record<RelAlias, string> = { source: 'r', j1: 'j1', j2: 'j2', j3: 'j3', j4: 'j4', j5: 'j5' };
const JOIN_ALIASES: readonly RelAlias[] = ['j1', 'j2', 'j3', 'j4', 'j5'];

const columnsById = new WeakMap<TableMeta, Map<string, Column>>();
function columnById(meta: TableMeta, id: string): Column {
  let byId = columnsById.get(meta);
  if (!byId) {
    byId = new Map([...meta.columnsByKey.values()].map((c) => [c.id, c]));
    columnsById.set(meta, byId);
  }
  const column = byId.get(id);
  if (!column || column.deletedAt) throw new Error(`report compiler: unknown column ${JSON.stringify(id)} on table ${meta.table.key}`);
  return column;
}

const rel = (ctx: Ctx, alias: RelAlias): Rel => {
  const r = ctx.rels.get(alias);
  if (!r) throw new Error(`report compiler: unknown alias ${JSON.stringify(alias)}`);
  return r;
};

/** An unregistered column type fails closed here (behaviourOf throws unknown_column). */
function refOf(sqlText: string, column: Column): Ref {
  const { storage } = behaviourOf(column);
  return {
    sql: sqlText,
    compare: storage.compare,
    orderable: storage.sortable && storage.shape === 'scalar',
    integer: isIntegerStorage(storage),
    text: storage.compare === 'text_ci',
    type: column.type,
  };
}

function resolveRef(refString: string, ctx: Ctx): Ref {
  const ref = parseRef(refString, ctx);
  if ('state' in ref) {
    need(ctx.state, 'state columns need a state_time source');
    const sqlText = stateColumnSql(ref.state);
    // state.key is an exact key (never empty); state.day a date; state.seconds a numeric (numeric from extract(epoch ...)).
    const compare = ref.state === 'key' ? 'text_ci' : ref.state === 'day' ? 'date' : 'numeric';
    return { sql: sqlText, compare, orderable: true, integer: false, text: false, type: `state.${ref.state}` };
  }
  const r = rel(ctx, ref.alias);
  if (ref.col === 'id') return { sql: `${r.sql}.${quoteIdent('id')}`, compare: 'uuid', orderable: true, integer: false, text: false, type: 'id' };
  const column = columnById(r.meta, ref.col);
  return refOf(`${r.sql}.${quoteIdent(column.physicalName)}`, column);
}

// ---- fn / type compatibility (§5.1 table), by compare family ----

const isNumeric = (r: Ref): boolean => r.compare === 'numeric';
const SUMMABLE = isNumeric;
const AVERAGEABLE = (r: Ref): boolean => isNumeric(r) && !r.integer;
const ORDERED = (r: Ref): boolean => isNumeric(r) || r.compare === 'date' || r.compare === 'timestamptz';
const DISTINCTABLE = (r: Ref): boolean => r.orderable && (r.text || isNumeric(r) || r.compare === 'date' || r.compare === 'uuid');
const GROUPABLE = (r: Ref): boolean => r.orderable;
const BUCKETABLE = (r: Ref): boolean => r.compare === 'date' || r.compare === 'timestamptz';

function need(ok: boolean, what: string): void {
  if (!ok) throw new Error(`report compiler: ${what}`);
}

// ---- keys ----

function checkKeys(def: ResolvedDefinition): void {
  need(def.dimensions.length <= REPORT_LIMITS.maxDimensions, `at most ${REPORT_LIMITS.maxDimensions} dimensions`);
  need(def.measures.length >= 1 && def.measures.length <= REPORT_LIMITS.maxMeasures, `1 to ${REPORT_LIMITS.maxMeasures} measures`);
  const seen = new Set<string>();
  for (const key of [...def.dimensions, ...def.measures].map((c) => c.key)) {
    need(COLUMN_KEY_RE.test(key) && key.length <= REPORT_LIMITS.keyMax, `invalid key ${JSON.stringify(key)}`);
    need(!key.includes('__'), `key ${JSON.stringify(key)} must not contain "__" (reserved for generated columns)`);
    need(!seen.has(key), `duplicate key ${JSON.stringify(key)}`);
    seen.add(key);
    quoteIdent(key);
  }
}

// ---- filters ----

const db = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (d) => new PostgresIntrospector(d),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});
/** Never read: `relativeSql` renders every relative date, so the JS clock plays no part. */
const UNUSED_NOW = new Date(0);

/**
 * One filter item. Its clauses' columns are ref strings: all `state.*` (compileStateClause) or all of one relation (a group
 * shares one alias), compiled with compileClause against the table behind it, then inlined to a SQL boolean.
 */
function filterSql(item: FilterItem, ctx: Ctx): string {
  const clauses = isFilterGroup(item) ? item.any : [item];
  need(clauses.length > 0, 'a filter group needs at least one clause');
  const refs = clauses.map((c) => parseRef(c.column, ctx));
  if (refs.some((r) => 'state' in r)) {
    need(
      refs.every((r) => 'state' in r),
      'a filter group cannot mix state and table columns',
    );
    need(ctx.state, 'state filters need a state_time source');
    return compileStateClause(item);
  }
  const cols = refs as { alias: RelAlias; col: string }[]; // none is a state ref here
  const aliases = new Set(cols.map((r) => r.alias));
  need(aliases.size === 1, 'every clause of a filter group must read the same table');
  const alias = [...aliases][0]!;
  const r = rel(ctx, alias);
  const keyOf = (col: string): string => (col === 'id' ? 'id' : columnById(r.meta, col).key);
  const keyedItem: FilterItem = isFilterGroup(item)
    ? { any: item.any.map((c, i) => ({ ...c, column: keyOf(cols[i]!.col) })) }
    : { ...item, column: keyOf(cols[0]!.col) };
  const access = Object.fromEntries([...r.meta.columnsByKey.keys()].map((k) => [k, 'edit'])) as Record<string, AccessLevel>;
  validateClauses(r.meta, [keyedItem], access);
  const expr = compileFilters(r.meta, [keyedItem], {
    tz: USER_SCHEDULE_TZ,
    now: UNUSED_NOW,
    alias: SQL_ALIAS[alias],
    relativeSql: (rd, family) => relativeRangeSql(rd, USER_SCHEDULE_TZ, family),
  });
  const compiled = sql`${expr}`.compile(db);
  const out = inlineParams(
    { sql: compiled.sql, parameters: compiled.parameters },
    compiled.parameters.map(() => ''),
  );
  assertSingleStatement(out);
  return out;
}

const filterClause = (where: FilterItem[] | undefined, ctx: Ctx): string =>
  where && where.length > 0 ? ` filter (where ${where.map((f) => filterSql(f, ctx)).join(' and ')})` : '';

/** The SQL conditions whose distinct-record counts bound how many people a measure's cell reflects (empty condition = every record). */
function contributors(def: ResolvedDefinition, key: string, ctx: Ctx): string[] {
  const m2 = def.measures.find((x) => x.key === key);
  // An override on a measure the draft no longer has is skipped: it takes no effect, and the read path fails closed on it (design note §11.1).
  if (!m2) return [];
  if (m2.fn === 'percent' && 'numerator' in m2) return [m2.numerator, m2.denominator].flatMap((k) => contributors(def, k, ctx));
  const conds = (m2.where ?? []).map((f) => filterSql(f, ctx));
  const ref = 'ref' in m2 && m2.ref ? resolveRef(m2.ref, ctx).sql : undefined;
  if (m2.fn === 'percent') return ['', conds.join(' and ')];
  if (ref) conds.push(`${ref} is not null`);
  return [conds.join(' and ')];
}

// ---- dimensions ----

function dimensionSql(d: ReportDimension, ctx: Ctx): string {
  const ref = resolveRef(d.ref, ctx);
  need(d.ref !== 'state.seconds', `dimension ${d.key}: state.seconds cannot be grouped`);
  need(GROUPABLE(ref), `dimension ${d.key}: a ${ref.type} column cannot be grouped`);
  if (!d.bucket) {
    // Free text and option columns treat NULL and '' alike everywhere else ("(Empty)"), so they must land in one group.
    return ref.text ? `nullif(${ref.sql}, '')` : ref.sql;
  }
  need(!d.scope, `dimension ${d.key}: a scope dimension cannot have a bucket`);
  need(BUCKETABLE(ref), `dimension ${d.key}: only date and datetime columns can be bucketed`);
  const tstz = ref.compare === 'timestamptz';
  // §6.3: timestamptz is shifted to the IST wall clock first; a date is cast to timestamp so date_trunc cannot pick up the session's TimeZone.
  const local = tstz ? `${ref.sql} at time zone ${quoteLiteral(USER_SCHEDULE_TZ)}` : `${ref.sql}::timestamp`;
  if (d.bucket === 'day') return tstz ? `(${local})::date` : ref.sql;
  need(ReportBucketEnum.safeParse(d.bucket).success, `dimension ${d.key}: unknown bucket`);
  return `date_trunc('${d.bucket}', ${local})::date`;
}

// ---- measures ----

interface MeasureSql {
  expr: string;
  helpers?: [string, string][];
}

function divided(expr: string, divideBy: number | undefined, key: string): string {
  if (divideBy === undefined) return expr;
  need(Number.isInteger(divideBy) && divideBy >= 1 && divideBy <= REPORT_LIMITS.divideByMax, `measure ${key}: divideBy must be an integer from 1 to ${REPORT_LIMITS.divideByMax}`);
  // ::numeric: an integer column's min/max (or an integer sum) divided by an integer would truncate
  return `(${expr})::numeric / ${divideBy}`;
}

function measureSql(m: ReportMeasure, ctx: Ctx, done: Map<string, { fn: string; expr: string }>): MeasureSql {
  const loose = m as { divideBy?: unknown; where?: unknown };
  if (m.fn !== 'sum' && m.fn !== 'avg' && m.fn !== 'min' && m.fn !== 'max')
    need(loose.divideBy === undefined, `measure ${m.key}: divideBy applies to sum, avg, min and max only`);
  if (m.fn === 'percent') {
    if (!('numerator' in m)) {
      need(Array.isArray(m.where) && m.where.length > 0, `measure ${m.key}: a share percent needs a non-empty where`);
      const matching = `count(*)${filterClause(m.where, ctx)}`;
      // ::numeric on the numerator: count is bigint, so count / count would divide as integers. The `__c` helper is the
      // matching count, so a rollup can recompute the share as 100 * c / n.
      return { expr: `100 * (${matching})::numeric / nullif(count(*), 0)`, helpers: [[`${m.key}__c`, matching]] };
    }
    need(loose.where === undefined, `measure ${m.key}: a ratio percent takes no where`);
    const part = (key: string, role: string): string => {
      const earlier = done.get(key);
      need(!!earlier, `measure ${m.key}: ${role} ${JSON.stringify(key)} must be an earlier measure`);
      need(earlier!.fn === 'count' || earlier!.fn === 'sum', `measure ${m.key}: ${role} ${key} must be a count or sum measure`);
      return earlier!.expr;
    };
    const num = part(m.numerator, 'numerator');
    const den = part(m.denominator, 'denominator');
    return { expr: `100 * (${num})::numeric / nullif(${den}, 0)` };
  }
  const f = filterClause(m.where, ctx);
  if (m.fn === 'count') {
    if (!m.ref) return { expr: `count(*)${f}` };
    return { expr: `count(${resolveRef(m.ref, ctx).sql})${f}` };
  }
  const ref = resolveRef(m.ref, ctx);
  if (m.fn === 'distinct') {
    need(DISTINCTABLE(ref), `measure ${m.key}: distinct does not apply to a ${ref.type} column`);
    return { expr: `count(distinct ${ref.sql})${f}` };
  }
  const allowed = m.fn === 'sum' ? SUMMABLE : m.fn === 'avg' ? AVERAGEABLE : ORDERED;
  need(allowed(ref), `measure ${m.key}: ${m.fn} does not apply to a ${ref.type} column`);
  need(m.divideBy === undefined || isNumeric(ref), `measure ${m.key}: divideBy needs a numeric column`);
  const wrap = (e: string): string => divided(e, m.divideBy, m.key);
  switch (m.fn) {
    case 'sum':
      return { expr: wrap(`coalesce(sum(${ref.sql})${f}, 0)`) };
    case 'avg':
      // The helpers carry the sum and count of the same (divided) values, so a rollup recomputes the average as s / n.
      return {
        expr: wrap(`avg(${ref.sql})${f}`),
        helpers: [
          [`${m.key}__s`, wrap(`sum(${ref.sql})${f}`)],
          [`${m.key}__n`, `count(${ref.sql})${f}`],
        ],
      };
    default:
      return { expr: wrap(`${m.fn}(${ref.sql})${f}`) };
  }
}

// ---- source ----

/** What FROM the select reads: the table itself, or (state_time, state-time.ts) the CTEs `w`, `h`, `iv`, `d` joined back to the table. */
interface SourcePlan {
  /** `name as (...)` texts for a leading `with`. */
  ctes: string[];
  /** The relation(s) after `from`, ending with the source table aliased `r`. */
  fromSql: string;
  /** Predicates that always apply. */
  where: string[];
  relations: string[];
}

function planSource(def: ResolvedDefinition, ctx: Ctx, ws: { id: string }): SourcePlan {
  const r = rel(ctx, 'source');
  const relation = matviewRelSql(r.meta);
  if (def.source.kind === 'table')
    return { ctes: [], fromSql: `${relation} as ${r.sql}`, where: [`${r.sql}.${quoteIdent('archived_at')} is null`], relations: [relation] };
  // state_time: the CTE d (one row per source row, state key and day) joins its source row; archived rows drop out in the join.
  const status = columnById(r.meta, def.source.statusColumnId);
  need(status.type === 'status', `column ${status.key} is not a status column`);
  const ctes = stateTimeCtes({ wsId: ws.id, tableId: r.meta.table.id, statusColumnId: status.id, windowDays: def.source.windowDays });
  const on = `${r.sql}.${quoteIdent('id')} = ${quoteIdent(STATE_ALIAS)}.${quoteIdent('row_id')} and ${r.sql}.${quoteIdent('archived_at')} is null`;
  return { ctes, fromSql: `${STATE_ALIAS}\n  join ${relation} as ${r.sql} on ${on}`, where: [], relations: [...STATE_TIME_RELATIONS, relation] };
}

/** A meta the compiler may read: this workspace's, in this workspace's schema, with only valid identifiers. */
function checkMeta(meta: TableMeta, ws: { id: string; schema: string }): TableMeta {
  need(meta.table.workspaceId === ws.id, `table ${meta.table.key} belongs to another workspace`);
  need(meta.schema === ws.schema, `table ${meta.table.key} is in schema ${meta.schema}, not ${ws.schema}`);
  for (const name of [meta.schema, meta.physicalName, ...[...meta.columnsByKey.values()].map((c) => c.physicalName)])
    need(IDENT_RE.test(name), `invalid identifier ${JSON.stringify(name)}`);
  return meta;
}

function buildContext(
  def: ResolvedDefinition,
  metas: ReadonlyMap<string, TableMeta>,
  ws: { id: string; schema: string },
): { ctx: Ctx; joinSql: string[]; relations: string[] } {
  const source = metas.get(def.source.tableId);
  need(!!source, `no metadata for table ${def.source.tableId}`);
  const rels = new Map<RelAlias, Rel>([['source', { meta: checkMeta(source!, ws), sql: quoteIdent(SQL_ALIAS.source) }]]);
  const ctx: Ctx = { rels, state: def.source.kind === 'state_time', aliases: new Map() };
  need(def.joins.length <= REPORT_LIMITS.maxJoins, `at most ${REPORT_LIMITS.maxJoins} joins`);
  const depth = new Map<RelAlias, number>([['source', 0]]);
  const names = new Set<string>(['source', 'state']);
  const joinSql: string[] = [];
  const relations: string[] = [];
  def.joins.forEach((j, i) => {
    need(!names.has(j.as), `join alias ${JSON.stringify(j.as)} is reserved or used twice`);
    names.add(j.as);
    const as = JOIN_ALIASES[i]!; // the SQL alias is positional; the definition's alias only names it in refs
    const fromAlias = j.from === 'source' ? 'source' : ctx.aliases.get(j.from);
    need(!!fromAlias, `unknown alias ${JSON.stringify(j.from)}`); // an earlier alias only: the map holds nothing else yet
    const from = rel(ctx, fromAlias!);
    const link = columnById(from.meta, j.linkColumnId);
    need(link.type === 'link' && !!link.linkTableId, `join ${j.as}: ${link.key} is not a link column`);
    need(j.tableId === link.linkTableId, `join ${j.as}: ${link.key} does not link to table ${j.tableId}`);
    const target = metas.get(j.tableId);
    need(!!target, `no metadata for table ${j.tableId}`);
    checkMeta(target!, ws);
    const d = depth.get(fromAlias!)! + 1;
    need(d <= REPORT_LIMITS.maxHops, `joins may be at most ${REPORT_LIMITS.maxHops} hops deep`);
    depth.set(as, d);
    const a = quoteIdent(SQL_ALIAS[as]);
    ctx.aliases.set(j.as, as);
    rels.set(as, { meta: target!, sql: a });
    const relation = matviewRelSql(target!);
    relations.push(relation);
    joinSql.push(
      `left join ${relation} as ${a} on ${a}.${quoteIdent('id')} = ${from.sql}.${quoteIdent(link.physicalName)} and ${a}.${quoteIdent('archived_at')} is null`,
    );
  });
  return { ctx, joinSql, relations };
}

// ---- compile ----

/**
 * `ws.schema` is the workspace's data schema, supplied by the caller: every meta used (the source and each join target)
 * must belong to `ws.id` and live in it, and the allow-list is anchored to it. No timezone is taken (§6.3: IST everywhere).
 * Throws on any invalid definition, and before returning when a relation falls outside the allow-list.
 * `opts.blankBelow` (k_min, design note docs/architecture/design/ce-l4-kmin.md §3.1) adds the hidden `__ns` (distinct subjects: the source row's id, so a
 * one-to-many join or a time-in-state slice counts a row once) and `__blank` (`__ns < k`) to every built group.
 */
export function compile(def: ResolvedDefinition, metas: ReadonlyMap<string, TableMeta>, ws: { id: string; tz?: string; schema: string }, opts: CompileOpts = {}): CompiledReport {
  need(isUuid(ws.id), 'workspace id is not a uuid');
  need(IDENT_RE.test(ws.schema), 'invalid workspace schema');
  need(def.version === 1, 'unsupported definition version');
  need(def.atTimeOf === undefined && def.dimensions.every((d) => d.at !== 'at_time'), 'at-time dimensions are not supported');
  checkKeys(def);
  const { ctx, joinSql, relations: joinRelations } = buildContext(def, metas, ws);
  const plan = planSource(def, ctx, ws);

  const items: string[] = [];
  const helperColumns: string[] = [];
  if (def.dimensions.length === 0) {
    items.push(`1::smallint as ${quoteIdent('__k')}`);
    helperColumns.push('__k');
  }
  const dimExprs = def.dimensions.map((d) => dimensionSql(d, ctx));
  def.dimensions.forEach((d, i) => items.push(`${dimExprs[i]} as ${quoteIdent(d.key)}`));
  const done = new Map<string, { fn: string; expr: string }>();
  for (const m of def.measures) {
    const { expr, helpers } = measureSql(m, ctx, done);
    done.set(m.key, { fn: m.fn, expr });
    items.push(`${expr} as ${quoteIdent(m.key)}`);
    for (const [name, hexpr] of helpers ?? []) {
      items.push(`${hexpr} as ${quoteIdent(name)}`);
      helperColumns.push(name);
    }
  }
  items.push(`count(*) as ${quoteIdent('__n')}`);
  helperColumns.push('__n');
  if (opts.blankBelow !== undefined) {
    need(Number.isInteger(opts.blankBelow) && opts.blankBelow >= REPORT_LIMITS.kMinMin && opts.blankBelow <= REPORT_LIMITS.kMinMax, 'blankBelow is an integer from 2 to 100');
    const id = `${rel(ctx, 'source').sql}.${quoteIdent('id')}`;
    const subjects = (cond = ''): string => `count(distinct ${id})${cond ? ` filter (where ${cond})` : ''}`;
    // The group's records, then, per overridden measure, the records that actually contribute to it (its where, and a non-null
    // value for sum/avg, which skip NULLs): a cell built from one person's value must blank however large the group is.
    const counts = [subjects()];
    for (const key of opts.overridden ?? []) counts.push(...contributors(def, key, ctx).map((c) => subjects(c)));
    items.push(`${counts[0]} as ${quoteIdent('__ns')}`, `(${counts.map((c) => `${c} < ${opts.blankBelow}`).join(' or ')}) as ${quoteIdent('__blank')}`);
    // the k this build used, so the read path can tell a build made before an override or the floor changed (fail closed on a mismatch)
    items.push(`${opts.blankBelow}::integer as ${quoteIdent('__kb')}`);
    // and the measures whose contributors `__blank` counted, so an override added for another measure at the same k is stale too
    items.push(`'${overriddenTag(opts.overridden ?? []).replace(/'/g, "''")}'::text as ${quoteIdent('__km')}`);
    helperColumns.push('__ns', '__blank', '__kb', '__km');
  }

  const where = [...plan.where, ...def.filters.map((f) => filterSql(f, ctx))];
  const relations = [...new Set([...plan.relations, ...joinRelations])];
  assertAllowedRelations(relations, ws.schema);

  const lines = [
    `select ${items.join(',\n       ')}`,
    `  from ${plan.fromSql}`,
    ...joinSql.map((j) => `  ${j}`),
    ...(where.length > 0 ? [` where ${where.join('\n   and ')}`] : []),
    ...(dimExprs.length > 0 ? [` group by ${dimExprs.join(', ')}`] : []),
  ];
  const selectSql = (plan.ctes.length > 0 ? `with ${plan.ctes.join(',\n')}\n` : '') + lines.join('\n');
  assertSingleStatement(selectSql);
  return { selectSql, dimensionColumns: def.dimensions.map((d) => d.key), measureColumns: def.measures.map((m) => m.key), helperColumns, relations, ...(opts.blankBelow === undefined ? {} : { blanked: { k: opts.blankBelow, keys: [...new Set(opts.overridden ?? [])].sort() } }) };
}

/** `blankBelow`: the k_min threshold; `overridden`: keys of the measures whose hidden cells a k reader may see (each gets its own contributor count). */
export interface CompileOpts {
  blankBelow?: number;
  overridden?: readonly string[];
}

/** The compiler provider (ReportsModule): the pure `compile`. */
@Injectable()
export class ReportCompiler {
  compile(def: ResolvedDefinition, metas: ReadonlyMap<string, TableMeta>, ws: { id: string; tz?: string; schema: string }, opts?: CompileOpts): CompiledReport {
    return compile(def, metas, ws, opts);
  }
}
