// The report designer's pure model: joins and their paths, the column refs a definition can use, buckets, the scope
// shield, measure functions per column type and the server's `problems` by path (analytics spec §5.1, §10.1).
// Pure: imported by the designer components and `node --test`. Every function returns a new definition.
import { ReportDefinitionSchema, type ColumnDTO } from "@wb/types";
import { suggestKey } from "../../lib/keys.ts";
import type { ReportDefinition, ReportDimension, ReportBucket, ReportMeasure, ReportProblem, ReportSource } from "../../lib/reports-dto.ts";

/** A report key: 2-40 characters, no double underscore (spec §5.1). */
export const REPORT_KEY_RE = /^(?!.*__)(?=.{2,40}$)[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
export const MAX_DIMENSIONS = 8;
export const MAX_MEASURES = 20;
export const MAX_JOINS = 5;
export const MAX_HOPS = 3;
const MAX_KEY = 40;
const RESERVED_ALIASES = ["source", "state"];

/** What the designer needs of a table: the columns by key, with the link target's table id. `dto` is the full column, when loaded. */
export type TableMeta = {
  id: string;
  key: string;
  name: string;
  columns: { key: string; label: string; type: string; linkTableId: string | null; dto?: ColumnDTO }[];
};

export function emptyDefinition(table: string): ReportDefinition {
  return { version: 1, source: { kind: "table", table }, joins: [], filters: [], dimensions: [], measures: [{ key: "rows", label: "Rows", fn: "count" }] };
}

/** A key from a label that is valid, at most 40 characters, has no `__`, is not reserved and is not in `taken`. */
export function uniqueKey(label: string, taken: readonly string[]): string {
  let base = suggestKey(label).replace(/__+/g, "_").slice(0, MAX_KEY - 3).replace(/_+$/, "") || "k_1";
  if (RESERVED_ALIASES.includes(base)) base = `${base}_1`;
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const key = `${base}_${n}`;
    if (!taken.includes(key)) return key;
  }
}

const tableByKey = (metas: readonly TableMeta[], key: string) => metas.find((t) => t.key === key);
const tableById = (metas: readonly TableMeta[], id: string | null) => (id ? metas.find((t) => t.id === id) : undefined);

/** The table an alias reads: `source`, or the target of a join's link column. */
function aliasTable(def: ReportDefinition, metas: readonly TableMeta[], alias: string): TableMeta | undefined {
  if (alias === "source") return tableByKey(metas, def.source.table);
  const join = def.joins.find((j) => j.as === alias);
  if (!join || !("from" in join)) return undefined;
  const from = aliasTable(def, metas, join.from);
  return tableById(metas, from?.columns.find((c) => c.key === join.link)?.linkTableId ?? null);
}

/** The ids of the tables the definition reads: the source and every join's target (the designer loads their columns). */
export function tablesInUse(def: ReportDefinition, metas: readonly TableMeta[]): string[] {
  const ids = new Set<string>();
  for (const alias of ["source", ...def.joins.map((j) => j.as)]) {
    const t = aliasTable(def, metas, alias);
    if (t) ids.add(t.id);
  }
  return [...ids];
}

/** Hops from the source: 0 for `source`, 1 for a join on it, and so on. */
function depth(def: ReportDefinition, alias: string): number {
  let d = 0;
  let cur = alias;
  while (cur !== "source") {
    const join = def.joins.find((j) => j.as === cur);
    if (!join || !("from" in join) || d > MAX_JOINS) return Infinity;
    cur = join.from;
    d++;
  }
  return d;
}

/** `Vehicles → Hub → City`: the table names from the source down to the alias. */
export function joinPath(def: ReportDefinition, metas: readonly TableMeta[], alias: string): string {
  const names: string[] = [];
  let cur = alias;
  for (let i = 0; i <= MAX_JOINS + 1; i++) {
    names.unshift(aliasTable(def, metas, cur)?.name ?? cur);
    if (cur === "source") break;
    const join = def.joins.find((j) => j.as === cur);
    cur = join && "from" in join ? join.from : "source";
  }
  return names.join(" → ");
}

export type LinkOption = { from: string; link: string; label: string; target: string; path: string };

/** The "Add linked table" choices: a link column of the source or of an earlier join, up to 3 hops and 5 joins. */
export function linkOptions(def: ReportDefinition, metas: readonly TableMeta[]): LinkOption[] {
  if (def.joins.length >= MAX_JOINS) return [];
  const out: LinkOption[] = [];
  for (const alias of ["source", ...def.joins.map((j) => j.as)]) {
    if (depth(def, alias) + 1 > MAX_HOPS) continue;
    const table = aliasTable(def, metas, alias);
    for (const c of table?.columns ?? []) {
      const target = c.type === "link" ? tableById(metas, c.linkTableId) : undefined;
      if (!target) continue;
      out.push({ from: alias, link: c.key, label: c.label, target: target.name, path: `${joinPath(def, metas, alias)} → ${target.name}` });
    }
  }
  return out;
}

export function addJoin(def: ReportDefinition, metas: readonly TableMeta[], from: string, link: string): ReportDefinition {
  if (def.joins.length >= MAX_JOINS) throw new Error(`A report has at most ${MAX_JOINS} joins`);
  if (!linkOptions(def, metas).some((o) => o.from === from && o.link === link)) {
    throw new Error(depth(def, from) + 1 > MAX_HOPS ? `A join is at most ${MAX_HOPS} hops deep` : `${from}.${link} is not a link column`);
  }
  const as = uniqueKey(link, [...RESERVED_ALIASES, ...def.joins.map((j) => j.as)]);
  return { ...def, joins: [...def.joins, { as, from, link }] };
}

const refAlias = (ref: string) => (ref.includes(".") ? ref.slice(0, ref.indexOf(".")) : "source");

/** Drop the clauses that read a removed alias; a group left with no clause goes too. */
function pruneFilters(filters: ReportDefinition["filters"], gone: (column: string) => boolean): ReportDefinition["filters"] {
  const out: ReportDefinition["filters"] = [];
  for (const item of filters) {
    if ("any" in item) {
      const any = item.any.filter((c) => !gone(c.column));
      if (any.length) out.push({ ...item, any });
    } else if (!gone(item.column)) out.push(item);
  }
  return out;
}

/** Remove a join, the joins below it, and every dimension, measure and filter that reads them. */
export function removeJoin(def: ReportDefinition, alias: string): ReportDefinition {
  const gone = new Set([alias]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const j of def.joins) {
      if (gone.has(j.as) || !("from" in j) || !gone.has(j.from)) continue;
      gone.add(j.as);
      grew = true;
    }
  }
  const readsGone = (column: string) => gone.has(refAlias(column)) && column.includes(".") && refAlias(column) !== "state";
  let measures = def.measures
    .map((m) => ("where" in m && m.where ? { ...m, where: pruneFilters(m.where, readsGone) } : m))
    .filter((m) => !("ref" in m && m.ref && readsGone(m.ref)))
    // a share percent whose whole condition read a removed table has nothing left to measure
    .filter((m) => !(m.fn === "percent" && !("numerator" in m) && m.where.length === 0));
  for (let changed = true; changed; ) {
    const keys = new Set(measures.map((m) => m.key));
    const next = measures.filter((m) => !("numerator" in m) || (keys.has(m.numerator) && keys.has(m.denominator)));
    changed = next.length !== measures.length;
    measures = next;
  }
  return pruneDisplay({
    ...def,
    joins: def.joins.filter((j) => !gone.has(j.as)),
    filters: pruneFilters(def.filters, readsGone),
    dimensions: def.dimensions.filter((d) => !readsGone(d.ref)),
    measures,
  });
}

/** `display` without the dimensions and measures the definition no longer has: the builder has no UI for `display`, so a stale key would block Save for good. */
export function pruneDisplay(def: ReportDefinition): ReportDefinition {
  if (!def.display) return def;
  const dims = new Set(def.dimensions.map((d) => d.key));
  const measures = new Set(def.measures.map((m) => m.key));
  const { groupBy, x, series, y, ...rest } = def.display;
  const display = {
    ...rest,
    ...(groupBy ? { groupBy: groupBy.filter((k) => dims.has(k)) } : {}),
    ...(x !== undefined && dims.has(x) ? { x } : {}),
    ...(series !== undefined && dims.has(series) ? { series } : {}),
    ...(y ? { y: y.filter((k) => measures.has(k)) } : {}),
  };
  return { ...def, display };
}

/** The definition without dimension `index` (and what `display` named of it). */
export const removeDimension = (def: ReportDefinition, index: number): ReportDefinition => pruneDisplay({ ...def, dimensions: def.dimensions.filter((_, j) => j !== index) });

const BUCKET_TYPES = ["date", "datetime", "created_at", "updated_at"];
/** A bucket (day, week, month, quarter, year in IST) only applies to date and datetime columns. */
export const bucketAllowed = (type: string): boolean => BUCKET_TYPES.includes(type);

/** Types with no equality: not usable as a dimension (spec §5.1). */
const NO_DIMENSION = ["file", "location", "long_text", "multi_select"];

export type RefOption = { ref: string; label: string; type: string; group: string; bucketable: boolean; dimensionable: boolean; dto?: ColumnDTO };

const STATE_REFS: RefOption[] = [
  { ref: "state.key", label: "State", type: "state_key", group: "Time in state", bucketable: false, dimensionable: true },
  { ref: "state.day", label: "Day", type: "state_day", group: "Time in state", bucketable: false, dimensionable: true },
  { ref: "state.seconds", label: "Seconds in state", type: "seconds", group: "Time in state", bucketable: false, dimensionable: false },
];

/** Every column ref the definition can use: the source, each join, and `state.*` for a time-in-state source. */
export function refOptions(def: ReportDefinition, metas: readonly TableMeta[]): RefOption[] {
  const out: RefOption[] = [];
  for (const alias of ["source", ...def.joins.map((j) => j.as)]) {
    const table = aliasTable(def, metas, alias);
    if (!table) continue;
    const prefix = alias === "source" ? "" : `${alias}.`;
    const group = joinPath(def, metas, alias);
    out.push({ ref: `${prefix}id`, label: "Row id", type: "id", group, bucketable: false, dimensionable: true });
    for (const c of table.columns) {
      out.push({ ref: `${prefix}${c.key}`, label: c.label, type: c.type, group, bucketable: bucketAllowed(c.type), dimensionable: !NO_DIMENSION.includes(c.type), dto: c.dto });
    }
  }
  return def.source.kind === "state_time" ? [...out, ...STATE_REFS] : out;
}

function takenKeys(def: ReportDefinition): string[] {
  return [...def.dimensions.map((d) => d.key), ...def.measures.map((m) => m.key)];
}

export function addDimension(def: ReportDefinition, metas: readonly TableMeta[], ref: string, label: string): ReportDefinition {
  if (def.dimensions.length >= MAX_DIMENSIONS) throw new Error(`A report has at most ${MAX_DIMENSIONS} dimensions`);
  if (!refOptions(def, metas).some((o) => o.ref === ref && o.dimensionable)) throw new Error(`${ref} cannot be a dimension`);
  const dim: ReportDimension = { key: uniqueKey(label, takenKeys(def)), label, ref };
  return { ...def, dimensions: [...def.dimensions, dim] };
}

/** The shield (scope dimension) is not allowed together with a bucket. */
export const canToggleScope = (dim: ReportDimension): boolean => !dim.bucket;

export function setScope(dim: ReportDimension, scope: boolean): ReportDimension {
  if (!canToggleScope(dim)) return dim;
  const rest = { ...dim };
  delete rest.scope;
  return scope ? { ...rest, scope: true } : rest;
}

/** A bucket clears the scope shield; `undefined` removes the bucket. */
export function setBucket(dim: ReportDimension, bucket: ReportBucket | undefined): ReportDimension {
  const rest = { ...dim };
  delete rest.bucket;
  if (bucket) {
    delete rest.scope;
    return { ...rest, bucket };
  }
  return rest;
}

export type MeasureFn = "count" | "sum" | "avg" | "min" | "max" | "distinct";
const NUMERIC = ["number", "currency"];
const MINMAX = [...NUMERIC, "date", "datetime", "created_at", "updated_at"];
const DISTINCT = ["text", "single_select", "status", "member", "link", "number", "date"];

/** The aggregate functions a column type allows (spec §5.1 table); with no column only `count`. */
export function measureFns(type: string | null): MeasureFn[] {
  const fns: MeasureFn[] = ["count"];
  if (!type) return fns;
  if ([...NUMERIC, "auto_number", "seconds"].includes(type)) fns.push("sum");
  if ([...NUMERIC, "seconds"].includes(type)) fns.push("avg");
  if (MINMAX.includes(type)) fns.push("min", "max");
  if (DISTINCT.includes(type)) fns.push("distinct");
  return fns;
}

export function addMeasure(def: ReportDefinition, measure: ReportMeasure): ReportDefinition {
  if (def.measures.length >= MAX_MEASURES) throw new Error(`A report has at most ${MAX_MEASURES} measures`);
  return { ...def, measures: [...def.measures, measure] };
}

/** The keys a ratio percent at `index` may name: earlier measures of `count` or `sum`. */
export function percentOperands(def: ReportDefinition, index: number): string[] {
  return def.measures.slice(0, index).filter((m) => m.fn === "count" || m.fn === "sum").map((m) => m.key);
}

export function setSource(def: ReportDefinition, source: ReportSource): ReportDefinition {
  return { ...def, source };
}

/** What the published definition schema refuses, as problems: `dimensions[0].label`, `measures`. */
export function definitionProblems(def: ReportDefinition): ReportProblem[] {
  const parsed = ReportDefinitionSchema.safeParse(def);
  if (parsed.success) return [];
  return parsed.error.issues.map((i) => ({
    path: i.path.reduce<string>((p, k) => (typeof k === "number" ? `${p}[${k}]` : p ? `${p}.${String(k)}` : String(k)), ""),
    code: "invalid_definition",
    message: i.message,
  }));
}

/**
 * The messages for a spot in the definition: `dimensions[1]` matches `dimensions[1].bucket`; `joins` matches `joins[0]`.
 * The server writes an index with a dot (`dimensions.1.bucket`), the browser's own check with brackets: both compare as dots.
 */
export function problemsAt(problems: readonly ReportProblem[], path: string): string[] {
  const dots = (p: string) => `${p.replace(/\[(\d+)\]/g, ".$1")}.`;
  return problems
    .filter((p) => dots(p.path).startsWith(dots(path)))
    .map((p) => p.message);
}
