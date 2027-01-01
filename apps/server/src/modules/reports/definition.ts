import { createHash } from 'node:crypto';
import {
  type ColumnType,
  type FilterItem,
  isFilterGroup,
  REPORT_LIMITS,
  reportFilterProblem,
  type ReportDefinition,
  type ReportDimension,
  type ReportMeasure,
  type ReportProblem,
} from '@wb/types';

// Report definitions on the server (spec §5.1, §5.3, §9). `resolveDefinition` maps the key form the API takes onto the id
// form that is stored, and checks everything that needs table metadata: tables and columns exist, links are forward,
// hop depth, the types each `fn` and dimension allow, and that the designer can view every table the report reads.
// `toKeyForm` is the reverse, used on every read; a deleted column or table comes back as a problem, never a throw.
// Pure: the caller loads the tables into a `ResolveCatalog` first (ReportsService).

/** A column as the resolver needs it. */
interface CatalogColumn {
  id: string;
  key: string;
  type: ColumnType;
  /** The target table of a `link` column. */
  linkTableId: string | null;
}

export interface CatalogTable {
  id: string;
  key: string;
  /** Live columns only (deleted ones are absent, so a stored reference to one is a problem). */
  columns: CatalogColumn[];
  /** Whether the designer has `view` on the table with their own access (§8.1). */
  canView: boolean;
  /** Keys of the columns the designer cannot see (access level `hidden`, §8.1); a report never reads them. */
  hidden?: readonly string[];
}

export interface ResolveCatalog {
  byKey(key: string): CatalogTable | undefined;
  byId(id: string): CatalogTable | undefined;
}

export function catalogOf(tables: readonly CatalogTable[]): ResolveCatalog {
  const byKey = new Map(tables.map((t) => [t.key, t]));
  const byId = new Map(tables.map((t) => [t.id, t]));
  return { byKey: (k) => byKey.get(k), byId: (i) => byId.get(i) };
}

/**
 * The id form (§5.3), stored in `reports.definition` and `live_definition`, and what the ReportCompiler takes (Task 20).
 * References: `"<columnId>"` (source), `"<alias>.<columnId>"` (a join), the literal `"id"` (the row id), and
 * `"state.key" | "state.day" | "state.seconds"` (state_time sources). Keys of dimensions, measures and join aliases stay keys.
 */
type ResolvedSource =
  | { kind: 'table'; tableId: string }
  | { kind: 'state_time'; tableId: string; statusColumnId: string; windowDays: number };
interface ResolvedJoin {
  as: string;
  /** `source` or an earlier alias. */
  from: string;
  linkColumnId: string;
  /** The table this join reads (the link's target). */
  tableId: string;
}
export interface ResolvedDefinition {
  version: 1;
  source: ResolvedSource;
  joins: ResolvedJoin[];
  atTimeOf?: string;
  filters: FilterItem[];
  dimensions: ReportDimension[];
  measures: ReportMeasure[];
  display?: ReportDefinition['display'];
}

export interface ResolveResult {
  /** Null when there are problems: nothing is stored from a definition that does not resolve. */
  resolved: ResolvedDefinition | null;
  problems: ReportProblem[];
  /** Every table read, the source first then the joins in order, without repeats. */
  sourceTableIds: string[];
}

type RefType = ColumnType | 'id' | 'state_key' | 'state_day' | 'state_seconds';

const DIMENSION_DENY: ReadonlySet<RefType> = new Set<RefType>(['file', 'photo_checklist', 'location', 'long_text', 'multi_select', 'sensitive', 'state_seconds']);
const BUCKETABLE: ReadonlySet<RefType> = new Set<RefType>(['date', 'datetime', 'created_at', 'updated_at', 'state_day']);
const SUM_TYPES: ReadonlySet<RefType> = new Set<RefType>(['number', 'currency', 'auto_number', 'state_seconds']);
const AVG_TYPES: ReadonlySet<RefType> = new Set<RefType>(['number', 'currency', 'state_seconds']);
const MINMAX_TYPES: ReadonlySet<RefType> = new Set<RefType>(['number', 'currency', 'date', 'datetime', 'created_at', 'updated_at']);
const DISTINCT_TYPES: ReadonlySet<RefType> = new Set<RefType>(['text', 'single_select', 'status', 'member', 'link', 'number', 'date', 'id']);
const STATE_TYPES: Record<string, RefType> = { key: 'state_key', day: 'state_day', seconds: 'state_seconds' };

const problem = (path: string, code: string, message: string): ReportProblem => ({ path, code, message });
const placeholder = (id: string): string => `missing_${id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8) || 'x'}`;

/** Key form → id form (§5.3), with every check that needs table metadata. */
export function resolveDefinition(def: ReportDefinition, catalog: ResolveCatalog): ResolveResult {
  const problems: ReportProblem[] = [];
  const add = (path: string, code: string, message: string): void => void problems.push(problem(path, code, message));
  const sourceTableIds: string[] = [];
  const noteTable = (id: string): void => void (sourceTableIds.includes(id) || sourceTableIds.push(id));

  const src = catalog.byKey(def.source.table);
  const tableOfAlias = new Map<string, CatalogTable | null>(); // alias → table (null: it did not resolve, so refs through it are not re-reported)
  const depthOf = new Map<string, number>([['source', 0]]);
  tableOfAlias.set('source', src ?? null);

  const checkHidden = (t: CatalogTable, colKey: string, path: string): void => {
    if (t.hidden?.includes(colKey)) add(path, 'hidden_column', `You cannot see the column "${colKey}" of "${t.key}", so a report cannot read it.`);
  };
  const checkView = (t: CatalogTable, path: string): void => {
    if (!t.canView) add(path, 'table_not_viewable', `You cannot view the table "${t.key}", so a report cannot read it.`);
  };
  if (!src) add('source.table', 'unknown_table', `Unknown table "${def.source.table}".`);
  else {
    noteTable(src.id);
    checkView(src, 'source.table');
  }

  let source: ResolvedSource | null = null;
  if (src) {
    if (def.source.kind === 'table') source = { kind: 'table', tableId: src.id };
    else {
      const sc = src.columns.find((c) => c.key === (def.source as { statusColumn: string }).statusColumn);
      if (!sc) add('source.statusColumn', 'unknown_column', `Unknown column "${def.source.statusColumn}" on "${src.key}".`);
      else if (sc.type !== 'status') add('source.statusColumn', 'not_status_column', `"${sc.key}" is not a status column.`);
      else if (src.hidden?.includes(sc.key)) add('source.statusColumn', 'hidden_column', `You cannot see the column "${sc.key}" of "${src.key}", so a report cannot read it.`);
      else source = { kind: 'state_time', tableId: src.id, statusColumnId: sc.id, windowDays: def.source.windowDays };
    }
  }

  if (def.joins.length > REPORT_LIMITS.maxJoins) add('joins', 'too_many_joins', `At most ${REPORT_LIMITS.maxJoins} joins.`);
  const joins: ResolvedJoin[] = [];
  def.joins.forEach((j, i) => {
    const at = `joins.${i}`;
    if (!('from' in j)) {
      add(at, 'not_supported', 'Joins from an at-time dimension are not available yet.');
      tableOfAlias.set(j.as, null);
      return;
    }
    const depth = (depthOf.get(j.from) ?? 0) + 1;
    depthOf.set(j.as, depth);
    if (depth > REPORT_LIMITS.maxHops) add(at, 'too_many_hops', `A join is at most ${REPORT_LIMITS.maxHops} hops from the source.`);
    if (!tableOfAlias.has(j.from)) {
      add(`${at}.from`, 'unknown_alias', `"${j.from}" is not "source" or an earlier join alias.`);
      tableOfAlias.set(j.as, null);
      return;
    }
    const from = tableOfAlias.get(j.from);
    if (!from) {
      tableOfAlias.set(j.as, null); // the cause is reported already
      return;
    }
    const link = from.columns.find((c) => c.key === j.link);
    if (!link) {
      add(`${at}.link`, 'unknown_column', `Unknown column "${j.link}" on "${from.key}".`);
      tableOfAlias.set(j.as, null);
      return;
    }
    if (link.type !== 'link' || !link.linkTableId) {
      add(`${at}.link`, 'not_a_link', `"${link.key}" is not a link column; a join follows a link from the row that holds it.`);
      tableOfAlias.set(j.as, null);
      return;
    }
    const target = catalog.byId(link.linkTableId);
    if (!target) {
      add(`${at}.link`, 'unknown_table', `The table "${link.key}" links to is not available.`);
      tableOfAlias.set(j.as, null);
      return;
    }
    checkHidden(from, link.key, `${at}.link`);
    noteTable(target.id);
    checkView(target, `${at}.link`);
    tableOfAlias.set(j.as, target);
    joins.push({ as: j.as, from: j.from, linkColumnId: link.id, tableId: target.id });
  });

  /** A reference: its id form and type, or null (a problem was added). */
  const ref = (r: string, path: string): { id: string; type: RefType } | null => {
    const dot = r.indexOf('.');
    const alias = dot < 0 ? null : r.slice(0, dot);
    const col = dot < 0 ? r : r.slice(dot + 1);
    if (alias === 'state') {
      if (def.source.kind !== 'state_time') {
        add(path, 'state_ref_not_allowed', `"${r}" is only available on a time-in-state source.`);
        return null;
      }
      const type = STATE_TYPES[col];
      if (!type) {
        add(path, 'unknown_column', `Unknown state column "${col}"; use state.key, state.day or state.seconds.`);
        return null;
      }
      return { id: r, type };
    }
    let table: CatalogTable | null | undefined;
    if (alias === null) table = tableOfAlias.get('source');
    else if (alias === 'source' || !tableOfAlias.has(alias)) {
      add(path, 'unknown_alias', `"${alias}" is not a join alias.`);
      return null;
    } else table = tableOfAlias.get(alias);
    if (!table) return null; // its table did not resolve; reported already
    if (col === 'id') return { id: alias === null ? 'id' : `${alias}.id`, type: 'id' };
    const c = table.columns.find((x) => x.key === col);
    if (!c) {
      add(path, 'unknown_column', `Unknown column "${col}" on "${table.key}".`);
      return null;
    }
    checkHidden(table, c.key, path);
    return { id: alias === null ? c.id : `${alias}.${c.id}`, type: c.type };
  };
  const filters = (items: readonly FilterItem[], path: string): FilterItem[] =>
    items.map((it, i): FilterItem => {
      if (isFilterGroup(it)) return { any: it.any.map((c, k) => filterClause(c, `${path}.${i}.any.${k}`)) };
      return filterClause(it, `${path}.${i}`);
    });
  const filterClause = (c: { column: string; op: string; value?: unknown }, path: string) => {
    const r = ref(c.column, `${path}.column`);
    const bad = r && reportFilterProblem(r.type, c);
    if (bad) add(`${path}.${bad.at}`, 'invalid_filter', bad.message);
    return { ...c, column: r?.id ?? c.column } as { column: string; op: never; value?: unknown };
  };

  const rFilters = filters(def.filters, 'filters');

  const dimensions = def.dimensions.map((d, i): ReportDimension => {
    const at = `dimensions.${i}`;
    if (d.at === 'at_time') add(`${at}.at`, 'not_supported', 'At-time dimensions are not available yet.');
    const r = ref(d.ref, `${at}.ref`);
    if (r) {
      if (DIMENSION_DENY.has(r.type)) add(`${at}.ref`, 'type_not_allowed', `A ${r.type.replace('_', ' ')} cannot be a dimension.`);
      if (d.bucket && !BUCKETABLE.has(r.type)) add(`${at}.bucket`, 'bucket_needs_date', 'A bucket needs a date or datetime reference.');
    }
    return { ...d, ref: r?.id ?? d.ref };
  });

  const measures = def.measures.map((m, i): ReportMeasure => {
    const at = `measures.${i}`;
    const where = 'where' in m && m.where ? filters(m.where, `${at}.where`) : undefined;
    if (m.fn === 'percent') return (where ? { ...m, where } : m) as ReportMeasure;
    const r = 'ref' in m && m.ref !== undefined ? ref(m.ref, `${at}.ref`) : null;
    if (r?.type === 'sensitive') add(`${at}.ref`, 'type_not_allowed', `A sensitive column cannot be used in a ${m.fn} measure.`);
    else if (r) {
      const allowed = m.fn === 'sum' ? SUM_TYPES : m.fn === 'avg' ? AVG_TYPES : m.fn === 'distinct' ? DISTINCT_TYPES : m.fn === 'count' ? null : MINMAX_TYPES;
      if (allowed && !allowed.has(r.type)) add(`${at}.ref`, 'type_not_allowed', `${m.fn} does not apply to a ${r.type.replace('_', ' ')} reference.`);
    }
    return { ...m, ...(r ? { ref: r.id } : {}), ...(where ? { where } : {}) } as ReportMeasure;
  });

  let atTimeOf: string | undefined;
  if (def.atTimeOf !== undefined) {
    add('atTimeOf', 'not_supported', 'atTimeOf is not available yet.');
    atTimeOf = ref(def.atTimeOf, 'atTimeOf')?.id;
  }

  if (problems.length > 0 || !source) return { resolved: null, problems, sourceTableIds };
  const resolved: ResolvedDefinition = {
    version: 1,
    source,
    joins,
    ...(atTimeOf !== undefined ? { atTimeOf } : {}),
    filters: rFilters,
    dimensions,
    measures,
    ...(def.display ? { display: def.display } : {}),
  };
  return { resolved, problems, sourceTableIds };
}

export interface KeyFormResult {
  definition: ReportDefinition;
  problems: ReportProblem[];
}

/**
 * Id form → key form (§5.3). A table or column that no longer exists comes back as `missing_<id prefix>` plus a problem
 * (`unknown_table` / `unknown_column`), so a draft with a deleted column still reads (and PUT then refuses it by key).
 */
export function toKeyForm(stored: ResolvedDefinition, catalog: ResolveCatalog): KeyFormResult {
  const problems: ReportProblem[] = [];
  const add = (path: string, code: string, message: string): void => void problems.push(problem(path, code, message));
  const tableOfAlias = new Map<string, CatalogTable | undefined>();
  const src = catalog.byId(stored.source.tableId);
  tableOfAlias.set('source', src);
  if (!src) add('source.table', 'unknown_table', 'The source table no longer exists.');

  let source: ReportDefinition['source'];
  if (stored.source.kind === 'table') source = { kind: 'table', table: src?.key ?? placeholder(stored.source.tableId) };
  else {
    const id = stored.source.statusColumnId;
    const col = src?.columns.find((c) => c.id === id);
    if (src && !col) add('source.statusColumn', 'unknown_column', 'The status column no longer exists.');
    source = { kind: 'state_time', table: src?.key ?? placeholder(stored.source.tableId), statusColumn: col?.key ?? placeholder(id), windowDays: stored.source.windowDays };
  }

  const joins = stored.joins.map((j, i): ReportDefinition['joins'][number] => {
    const from = tableOfAlias.get(j.from);
    const target = catalog.byId(j.tableId);
    tableOfAlias.set(j.as, target);
    const link = from?.columns.find((c) => c.id === j.linkColumnId);
    if (from && !link) add(`joins.${i}.link`, 'unknown_column', `A link column of "${from.key}" no longer exists.`);
    else if (from && link && !target) add(`joins.${i}.link`, 'unknown_table', `The table "${link.key}" links to no longer exists.`);
    return { as: j.as, from: j.from, link: link?.key ?? placeholder(j.linkColumnId) };
  });

  const key = (r: string, path: string): string => {
    const dot = r.indexOf('.');
    const alias = dot < 0 ? null : r.slice(0, dot);
    const col = dot < 0 ? r : r.slice(dot + 1);
    if (alias === 'state') return r;
    if (col === 'id') return r;
    const table = tableOfAlias.get(alias ?? 'source');
    const c = table?.columns.find((x) => x.id === col);
    if (c) return alias === null ? c.key : `${alias}.${c.key}`;
    if (table) add(path, 'unknown_column', 'A column this report reads no longer exists.');
    return alias === null ? placeholder(col) : `${alias}.${placeholder(col)}`;
  };
  const filters = (items: readonly FilterItem[], path: string): FilterItem[] =>
    items.map((it, i): FilterItem =>
      isFilterGroup(it)
        ? { any: it.any.map((c, k) => ({ ...c, column: key(c.column, `${path}.${i}.any.${k}.column`) })) }
        : { ...it, column: key(it.column, `${path}.${i}.column`) },
    );

  const definition: ReportDefinition = {
    version: 1,
    source,
    joins,
    ...(stored.atTimeOf !== undefined ? { atTimeOf: key(stored.atTimeOf, 'atTimeOf') } : {}),
    filters: filters(stored.filters, 'filters'),
    dimensions: stored.dimensions.map((d, i) => ({ ...d, ref: key(d.ref, `dimensions.${i}.ref`) })),
    measures: stored.measures.map((m, i): ReportMeasure => {
      const where = 'where' in m && m.where ? filters(m.where, `measures.${i}.where`) : undefined;
      const r = 'ref' in m && m.ref !== undefined ? key(m.ref, `measures.${i}.ref`) : undefined;
      return { ...m, ...(r !== undefined ? { ref: r } : {}), ...(where ? { where } : {}) } as ReportMeasure;
    }),
    ...(stored.display ? { display: stored.display } : {}),
  };
  return { definition, problems };
}

/** Canonical JSON: object keys sorted, so two equal definitions hash alike whatever the key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * `live_hash` (§9.1): sha-256 of the canonical id form WITHOUT what does not shape the SQL (dimension and measure labels,
 * `display`). The build (Task 23) stores it; `draftDiffers` on the report DTO is "the draft hashes differently".
 */
export function definitionHash(d: ResolvedDefinition): string {
  const { display: _display, ...rest } = d;
  const shape = {
    ...rest,
    dimensions: d.dimensions.map(({ label: _l, ...x }) => x),
    measures: d.measures.map(({ label: _l, ...x }) => x),
  };
  return createHash('sha256').update(canonical(shape)).digest('hex');
}
