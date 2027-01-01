// `rules.link_filter` (CE-O7 G1): a JSONLogic condition over the rows of a link field's target table. `{"var": "city"}` reads
// a column of the target row; `{"var": "form.city"}` reads another field of this form. The form references are replaced by
// their values (as literals) before the filter leaves the form, so a host or a service only ever sees a condition over the
// target's own columns. The filter is data for the host to apply, never text to splice into a query.
import type { JsonLogic } from "@wb/types";

export const FORM_REF_PREFIX = "form.";

function varPath(args: unknown): string | null {
  const first = Array.isArray(args) ? args[0] : args;
  return typeof first === "string" ? first : null;
}

/** The target-row columns and the form fields a filter reads (`var` paths only; a dotted column path counts by its head). */
export function linkFilterRefs(filter: unknown): { columns: string[]; formFields: string[] } {
  const columns = new Set<string>();
  const formFields = new Set<string>();
  const walk = (e: unknown): void => {
    if (Array.isArray(e)) return e.forEach(walk);
    if (e === null || typeof e !== "object") return;
    const keys = Object.keys(e);
    if (keys.length !== 1) return;
    const op = keys[0]!;
    const args = (e as Record<string, unknown>)[op];
    if (op === "var") {
      const p = varPath(args);
      if (p === null || p === "") return;
      if (p.startsWith(FORM_REF_PREFIX)) formFields.add(p.slice(FORM_REF_PREFIX.length).split(".")[0]!);
      else columns.add(p.split(".")[0]!);
      return;
    }
    walk(args);
  };
  walk(filter);
  return { columns: [...columns], formFields: [...formFields] };
}

/** A form value as a JSONLogic literal: scalars and lists of scalars; a row reference becomes its id; anything else is null. */
function literal(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (Array.isArray(v)) return v.map(literal).filter((x) => !Array.isArray(x));
  if (typeof v === "object" && typeof (v as { id?: unknown }).id === "string") return (v as { id: string }).id;
  return null;
}

/** A literal that is a list of plain values is safe as is; JSONLogic only reads a one-key object as an operator, and `literal` never yields an object. */
export function resolveLinkFilter(filter: JsonLogic, form: Record<string, unknown> | undefined): JsonLogic {
  const walk = (e: unknown): unknown => {
    if (Array.isArray(e)) return e.map(walk);
    if (e === null || typeof e !== "object") return e;
    const keys = Object.keys(e);
    if (keys.length !== 1) return e;
    const op = keys[0]!;
    const args = (e as Record<string, unknown>)[op];
    if (op === "var") {
      const p = varPath(args);
      if (p?.startsWith(FORM_REF_PREFIX)) {
        const [head, ...rest] = p.slice(FORM_REF_PREFIX.length).split(".");
        const own = (o: unknown, k: string): unknown => (o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k) ? (o as Record<string, unknown>)[k] : undefined);
        let v: unknown = own(form, head!);
        for (const k of rest) v = own(v, k);
        return literal(v);
      }
      return e;
    }
    // own property even for a key such as `__proto__` (a computed key in an object literal would set the prototype)
    return Object.fromEntries([[op, walk(args)]]);
  };
  return walk(filter) as JsonLogic;
}

/** Largest `link_filter` a definition may carry: serialized length, and conditions in an `and` / `or` (nesting is already limited by the supported shape). */
export const MAX_LINK_FILTER_LENGTH = 4000;
export const MAX_LINK_FILTER_CONDITIONS = 20;

/** A stable key of a resolved filter (for query keys and change detection). */
export const linkFilterKey = (filter: JsonLogic | null | undefined): string => (filter === null || filter === undefined ? "" : JSON.stringify(filter));

/** One condition of the row-list API (`FilterClause` of @wb/types), or an OR-group of them. */
export type LinkFilterClause = { column: string; op: "eq" | "neq" | "in" | "is_empty" | "is_not_empty"; value?: unknown };
export type LinkFilterItem = LinkFilterClause | { any: LinkFilterClause[] };

const isVar = (e: unknown): e is { var: unknown } => !!e && typeof e === "object" && !Array.isArray(e) && Object.keys(e).length === 1 && "var" in e;
const isPlain = (e: unknown): boolean => e === null || ["string", "number", "boolean"].includes(typeof e);

function leaf(e: unknown): LinkFilterClause | null {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  const keys = Object.keys(e);
  if (keys.length !== 1) return null;
  const op = keys[0]!;
  const args = (e as Record<string, unknown>)[op];
  if (!Array.isArray(args) || args.length !== 2) return null;
  const col = (x: unknown): string | null => {
    if (!isVar(x)) return null;
    const p = varPath(x.var);
    return p && !p.startsWith(FORM_REF_PREFIX) && !p.includes(".") ? p : null;
  };
  if (op === "==" || op === "!=" || op === "===" || op === "!==") {
    const [a, b] = args;
    const column = col(a) ?? col(b);
    const value = col(a) !== null ? b : a;
    if (column === null || !isPlain(value) || col(a) !== null === (col(b) !== null)) return null;
    const eq = op === "==" || op === "===";
    if (value === null) return { column, op: eq ? "is_empty" : "is_not_empty" };
    return { column, op: eq ? "eq" : "neq", value };
  }
  if (op === "in") {
    const [a, b] = args;
    const column = col(a);
    if (column === null || !Array.isArray(b) || b.length === 0 || b.length > 1000 || !b.every((x) => isPlain(x) && x !== null)) return null;
    return { column, op: "in", value: b };
  }
  return null;
}

/**
 * A resolved `link_filter` as the row-list filters, or null when it uses more than the supported shapes: `and` of conditions,
 * each a column compared with `==` / `!=` / `in` to a value, or an `or` of two or more such conditions. Everything a host or
 * service has to apply is therefore data of this shape, never a query built from the rule.
 */
export function linkFilterItems(filter: unknown): LinkFilterItem[] | null {
  const one = (e: unknown): LinkFilterItem | null => {
    const l = leaf(e);
    if (l) return l;
    if (e && typeof e === "object" && !Array.isArray(e) && Object.keys(e).length === 1 && "or" in e) {
      const list = (e as { or: unknown }).or;
      if (!Array.isArray(list) || list.length < 2 || list.length > 20) return null;
      const any = list.map(leaf);
      return any.every((x): x is LinkFilterClause => x !== null) ? { any } : null;
    }
    return null;
  };
  if (filter && typeof filter === "object" && !Array.isArray(filter) && Object.keys(filter).length === 1 && "and" in filter) {
    const list = (filter as { and: unknown }).and;
    if (!Array.isArray(list) || list.length === 0) return null;
    if (list.length > MAX_LINK_FILTER_CONDITIONS) return null;
    const items = list.map(one);
    return items.every((x): x is LinkFilterItem => x !== null) ? items : null;
  }
  const single = one(filter);
  return single ? [single] : null;
}

/** True when `filter` (before its form references are resolved) is a shape `linkFilterItems` can express. */
export const isSupportedLinkFilter = (filter: JsonLogic, form: Record<string, unknown> = {}): boolean => {
  if (JSON.stringify(filter).length > MAX_LINK_FILTER_LENGTH) return false;
  const refs = linkFilterRefs(filter).formFields;
  const stand = Object.fromEntries(refs.map((k) => [k, "x"]));
  return linkFilterItems(resolveLinkFilter(filter, { ...form, ...stand })) !== null;
};
