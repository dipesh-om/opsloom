// Pure rewriters for a column key rename (Task 14): each takes the stored JSON that names columns by key and returns the same shape
// with `from` replaced by `to`. Nothing here reads or writes the database; `rename-column.ts` decides where each one applies.
// A value that does not name the column comes back deep-equal (callers compare with isDeepStrictEqual to skip the write).

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => v !== null && typeof v === 'object' && !Array.isArray(v);

const escapeRe = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `literal` (a dotted reference such as `row.qty`) replaced by `replacement`, inside any string of the value: a template, a JSONLogic
 * `var`, a scope, a JSONPath mapping. It must start a path (not `xrow.qty`, not `a.row.qty`; `$.row.qty` is a path start) and end a
 * segment (not `row.qty_x`).
 */
export function rewriteRefs<T>(value: T, literal: string, replacement: string): T {
  const re = new RegExp(`(?:(?<=\\$\\.)|(?<![A-Za-z0-9_.$]))${escapeRe(literal)}(?![A-Za-z0-9_])`, 'g');
  const head = literal.slice(0, literal.indexOf('.') + 1);
  const walk = (v: Json): Json => {
    if (typeof v === 'string') return v.includes(head) ? v.replace(re, replacement) : v;
    if (Array.isArray(v)) return v.map(walk);
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** `row.<from>`: the column of the row an expression is evaluated on. */
export const rewriteRowRefs = <T>(value: T, from: string, to: string): T => rewriteRefs(value, `row.${from}`, `row.${to}`);

/** `payload.row.<from>`: the same cell as an invoker's mapping or condition sees it. */
export const rewritePayloadRowRefs = <T>(value: T, from: string, to: string): T => rewriteRefs(value, `payload.row.${from}`, `payload.row.${to}`);

/** `row.<link>.<from>` for each link column that points at the renamed table (one level of traversal): a scope or condition of ANOTHER table. */
export function rewriteLinkedRefs<T>(value: T, links: readonly string[], from: string, to: string): T {
  return links.reduce((v, l) => rewriteRefs(v, `row.${l}.${from}`, `row.${l}.${to}`), value);
}

/**
 * Rule input mappings (`{name: {column}}`): `{column: from}` becomes `{column: to}` and so does a row check's `{previous: from}`;
 * a `{link, column}` names a column of another table and stays.
 */
export function rewriteInputs(inputs: Json, from: string, to: string): Json {
  if (!isObj(inputs)) return inputs;
  return Object.fromEntries(
    Object.entries(inputs).map(([name, src]) => [
      name,
      isObj(src) && src.column === from && src.link === undefined ? { ...src, column: to } : isObj(src) && src.previous === from ? { ...src, previous: to } : src,
    ]),
  );
}

/** Whether `inputs` names the column explicitly (so a reader that does not is one that found it by same-name auto-mapping). */
export function namesColumn(inputs: Json, key: string): boolean {
  return isObj(inputs) && Object.values(inputs).some((s) => isObj(s) && ((s.column === key && s.link === undefined) || s.previous === key));
}

interface Reader {
  inputs?: Json;
  asOf?: Json;
  columns?: string[];
  [k: string]: Json;
}

/**
 * A calc spec or a row check that reads `from`. Mapped inputs, `asOf` and a check's named `columns` follow. An input the rule declares
 * under the column's own name and the spec leaves unmapped was read by same-name auto-mapping: it gets the explicit mapping
 * `{<from>: {column: <to>}}`, so the rule keeps its input name and now reads the renamed column.
 */
export function rewriteReader<T extends Reader>(spec: T, from: string, to: string, declared: ReadonlySet<string>): T {
  const inputs = rewriteInputs(spec.inputs ?? {}, from, to) as Record<string, Json>;
  const out: Reader = { ...spec };
  if (declared.has(from) && inputs[from] === undefined) out.inputs = { ...inputs, [from]: { column: to } };
  else if (spec.inputs !== undefined) out.inputs = inputs;
  if (isObj(spec.asOf) && spec.asOf.column === from) out.asOf = { ...spec.asOf, column: to };
  if (spec.columns) out.columns = spec.columns.map((c) => (c === from ? to : c));
  return out as T;
}

/** Filter items: clauses `{column}` and OR-groups `{any: [clauses]}`. Qualified refs (`alias.col`) are a join's and do not match. */
export function rewriteFilterItems(items: Json, from: string, to: string): Json {
  if (!Array.isArray(items)) return items;
  return items.map((it) => {
    if (!isObj(it)) return it;
    if (Array.isArray(it.any)) return { ...it, any: rewriteFilterItems(it.any, from, to) };
    return it.column === from ? { ...it, column: to } : it;
  });
}

/** A stored sort: the legacy single `{column}` object or an array of them. */
export function rewriteSorts(sort: Json, from: string, to: string): Json {
  if (Array.isArray(sort)) return sort.map((s) => (isObj(s) && s.column === from ? { ...s, column: to } : s));
  return isObj(sort) && sort.column === from ? { ...sort, column: to } : sort;
}

/** A view's `columns` layout (`[{key}]`). */
export function rewriteLayoutColumns(columns: Json, from: string, to: string): Json {
  return Array.isArray(columns) ? columns.map((c) => (isObj(c) && c.key === from ? { ...c, key: to } : c)) : columns;
}

/** Any `column` member equal to the key, at any depth (a form definition's fields and nested field groups). The field's own `key` is not a column. */
export function rewriteColumnMembers<T>(value: T, from: string, to: string): T {
  const walk = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(walk);
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'column' && x === from ? to : walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** The form members that read the row (a field's prefill and conditions, a section's condition, an action's `when` and inputs). */
const FORM_ROW_MEMBERS: ReadonlySet<string> = new Set(['prefill', 'visible_if', 'required_if', 'read_only_if', 'when', 'inputs']);
/**
 * Inside a field's `rules`: the computed expression (JSONLogic over the form root, which includes `row`), the display template
 * (`{{row.x}}`) and root path (`row.x`), and the input templates of a verification field and of an options source (rendered against the form root).
 */
const FORM_RULE_ROW_MEMBERS: ReadonlySet<string> = new Set(['expression', 'text', 'path', 'inputs']);

/** `{var: <path>}` of a link_filter (over the TARGET table's row): a bare column path whose head is `from`; `form.<field>` reads are the form's. */
function rewriteLinkFilter(filter: Json, from: string, to: string): Json {
  const head = (p: string): string => (p === from || p.startsWith(`${from}.`) ? to + p.slice(from.length) : p);
  const walk = (e: Json): Json => {
    if (Array.isArray(e)) return e.map(walk);
    if (!isObj(e)) return e;
    const keys = Object.keys(e);
    if (keys.length === 1 && keys[0] === 'var') {
      const a = e.var;
      if (typeof a === 'string') return { var: a.startsWith('form.') ? a : head(a) };
      if (Array.isArray(a) && typeof a[0] === 'string') return { var: [a[0].startsWith('form.') ? a[0] : head(a[0]), ...a.slice(1)] };
      return e;
    }
    return Object.fromEntries(Object.entries(e).map(([k, x]) => [k, walk(x)]));
  };
  return walk(filter);
}

/** The templates of a function's bindings (`expr`, `filters[].value`) are rendered against the form root, which includes `row`. */
function rewriteBindingTemplates(fn: Json, from: string, to: string): Json {
  if (!isObj(fn) || !Array.isArray(fn.bindings)) return fn;
  return {
    ...fn,
    bindings: fn.bindings.map((b) => {
      if (!isObj(b)) return b;
      const out: Record<string, Json> = { ...b };
      if (b.expr !== undefined) out.expr = rewriteRowRefs(b.expr, from, to);
      if (Array.isArray(b.filters)) out.filters = b.filters.map((f) => (isObj(f) && f.value !== undefined ? { ...f, value: rewriteRowRefs(f.value, from, to) } : f));
      return out;
    }),
  };
}

/** Which table a form definition is rewritten for: `tableKey` is the renamed table's key; `ownTable: false` is a form of ANOTHER table (only the link filters that read this table). */
export interface FormRewriteScope {
  tableKey: string;
  /** The renamed table's id: a `rules.table` or a binding `table` may hold it instead of the key. */
  tableId?: string;
  ownTable?: boolean;
  /** The columns of THIS form's table that are links to the renamed table: a bound link field takes its target from the column and has no `rules.table`. */
  linkKeys?: readonly string[];
}

/**
 * A form definition renamed: `column` members, and `row.<from>` (a prefill, a JSONLogic `var`, a template) inside the members that read the
 * row. A label, a title or a description that says `row.x` is text, not a reference. A `column` inside an object that names ANOTHER table
 * (a function binding `{table, column, filters[].column}`) belongs to that table and stays. A link field to the renamed table carries a
 * `link_filter` over that table's columns; it follows, in a form of any table. Without a `scope` every `column` member is this table's.
 */
export function rewriteFormDefinition<T>(def: T, from: string, to: string, scope?: FormRewriteScope): T {
  const own = scope?.ownTable !== false;
  const isThis = (t: unknown): boolean => !!scope && (t === scope.tableKey || (scope.tableId !== undefined && t === scope.tableId));
  const walk = (v: Json, cols: boolean): Json => {
    if (Array.isArray(v)) return v.map((x) => walk(x, cols));
    if (!isObj(v)) return v;
    const mine = !scope || typeof v.table !== 'string' ? cols : isThis(v.table);
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => {
        if (own && FORM_ROW_MEMBERS.has(k)) return [k, rewriteRowRefs(x, from, to)];
        if (k === 'rules' && isObj(x)) {
          // the target of a link field: `rules.table` (key or id), else the table its bound column links to
          const linksHere = !!scope && x.link_filter !== undefined && (x.table !== undefined ? isThis(x.table) : typeof v.column === 'string' && !!scope.linkKeys?.includes(v.column));
          return [
            k,
            Object.fromEntries(
              Object.entries(x).map(([rk, rx]) => [
                rk,
                own && FORM_RULE_ROW_MEMBERS.has(rk)
                  ? rewriteRowRefs(rx, from, to)
                  : rk === 'link_filter' && linksHere
                    ? rewriteLinkFilter(rx, from, to)
                    : rk === 'options_source' && own && isObj(rx) && rx.inputs !== undefined
                      ? { ...rx, inputs: rewriteRowRefs(rx.inputs, from, to) }
                      : rk === 'function' && own
                        ? rewriteBindingTemplates(walk(rx, mine), from, to)
                        : walk(rx, mine),
              ]),
            ),
          ];
        }
        return [k, k === 'column' && x === from && mine ? to : walk(x, mine)];
      }),
    );
  };
  return walk(def, own) as T;
}

/** Mapping targets (`{inputPath: {column}}`, transition mappings, emitter write-back, transform maps). A `{run}` target stays. */
export function rewriteMappingTargets(map: Json, from: string, to: string): Json {
  if (!isObj(map)) return map;
  return Object.fromEntries(Object.entries(map).map(([k, t]) => [k, isObj(t) && t.column === from ? { ...t, column: to } : t]));
}

/** Transform steps: a rule step's inputs and asOf, any step's `map`. */
export function rewriteTransforms(transforms: Json, from: string, to: string): Json {
  if (!Array.isArray(transforms)) return transforms;
  return transforms.map((t) => {
    if (!isObj(t)) return t;
    const out: Record<string, Json> = { ...t };
    if (t.inputs !== undefined) out.inputs = rewriteInputs(t.inputs, from, to);
    if (isObj(t.asOf) && t.asOf.column === from) out.asOf = { ...t.asOf, column: to };
    if (t.map !== undefined) out.map = rewriteMappingTargets(t.map, from, to);
    return out;
  });
}

/**
 * Commit effects. An effect on the renamed table has its `values` keys and its `target.lookup.column` renamed; when the workflow is bound
 * to the renamed table (`bound`), `target.linkColumn` names one of its columns and the row references in the values, the condition, a
 * ledger_post's config and a fired transition's `input` follow. A for_each's inner effect is rewritten the same way (its own table
 * decides its `values` keys; `row` is still the bound row).
 */
export function rewriteEffects(effects: Json, ctx: { tableId: string; bound: boolean }, from: string, to: string): Json {
  if (!Array.isArray(effects)) return effects;
  const one = (e: Json): Json => {
    if (!isObj(e)) return e;
    let out: Record<string, Json> = { ...e };
    if (e.table === ctx.tableId) {
      if (isObj(e.values)) out.values = Object.fromEntries(Object.entries(e.values).map(([k, v]) => [k === from ? to : k, v]));
      const lookup = isObj(e.target) && isObj(e.target.lookup) ? e.target.lookup : null;
      if (lookup && lookup.column === from) out.target = { ...(e.target as Record<string, Json>), lookup: { ...lookup, column: to } };
    }
    if (ctx.bound) {
      if (isObj(out.target) && out.target.linkColumn === from) out.target = { ...out.target, linkColumn: to };
      if (out.values !== undefined) out.values = rewriteRowRefs(out.values, from, to);
      if (out.condition !== undefined) out.condition = rewriteRowRefs(out.condition, from, to);
      if (out.ledger !== undefined) out = { ...out, ledger: rewriteRowRefs(out.ledger, from, to) };
      if (out.input !== undefined) out.input = rewriteRowRefs(out.input, from, to);
    }
    if (isObj(e.effect)) out.effect = one(e.effect);
    return out;
  };
  return effects.map(one);
}

const asObj = (v: Json): Record<string, Json> | null => (isObj(v) ? v : null);

/** The settings that name this table's own columns by key: record layout, count pills and the birthday rule. */
export function rewriteOwnSettings(settings: Json, from: string, to: string): Json {
  const s = asObj(settings);
  if (!s) return settings;
  const out: Record<string, Json> = { ...s };
  const layout = asObj(s.recordLayout);
  if (layout && Array.isArray(layout.sections)) {
    out.recordLayout = {
      ...layout,
      sections: layout.sections.map((sec) => (isObj(sec) && Array.isArray(sec.fields) ? { ...sec, fields: sec.fields.map((f) => (f === from ? to : f)) } : sec)),
    };
  }
  const pills = asObj(s.countPills);
  if (pills && pills.column === from) out.countPills = { ...pills, column: to };
  const bd = asObj(s.birthdayRule);
  if (bd) {
    const next: Record<string, Json> = { ...bd };
    for (const f of ['dobColumn', 'schemeColumn', 'contactColumn', 'nameColumn']) if (bd[f] === from) next[f] = to;
    if (bd.eligible !== undefined) next.eligible = rewriteFilterItems(bd.eligible, from, to);
    out.birthdayRule = next;
  }
  return out;
}

/** The filters of the related views whose source is a link column of the renamed table (`isOurs`): they name the related table's columns by key. */
export function rewriteRelatedViewFilters(settings: Json, from: string, to: string, isOurs: (linkColumnId: string) => boolean): Json {
  const s = asObj(settings);
  if (!s || !Array.isArray(s.relatedViews)) return settings;
  return {
    ...s,
    relatedViews: s.relatedViews.map((v) => {
      const src = isObj(v) ? asObj(v.source) : null;
      if (!isObj(v) || !src || src.kind !== 'link' || typeof src.linkColumnId !== 'string' || !isOurs(src.linkColumnId) || v.filters === undefined) return v;
      return { ...v, filters: rewriteFilterItems(v.filters, from, to) };
    }),
  };
}

const renameInList = (v: Json, from: string, to: string): Json => (Array.isArray(v) ? v.map((c) => (c === from ? to : c)) : v);

/**
 * An invoker (`config` and `input_mapping`). An invoker on the renamed table (`table_id`): a row_updated `columns` list and `condition`,
 * and the `payload.row.<key>` paths of its mappings. A fan-out over the renamed table (`fanOut.tableId`, `fanOut.ready.tableId`): its
 * `filters` and `columns`, and the mapped `payload.row.<key>` paths of the invoker. Anything else comes back unchanged.
 */
export function rewriteInvoker(inv: { table_id: string | null; config: Json; input_mapping: Json }, tableId: string, from: string, to: string): { config: Json; input_mapping: Json } {
  let config = asObj(inv.config) ? { ...(inv.config as Record<string, Json>) } : null;
  let mapped = false;
  if (config && inv.table_id === tableId) {
    mapped = true;
    if (config.columns !== undefined) config.columns = renameInList(config.columns, from, to);
    if (config.condition !== undefined) config.condition = rewritePayloadRowRefs(rewriteRowRefs(config.condition, from, to), from, to);
  }
  const fan = config ? asObj(config.fanOut) : null;
  if (config && fan) {
    const next: Record<string, Json> = { ...fan };
    if (fan.tableId === tableId) {
      mapped = true;
      if (fan.filters !== undefined) next.filters = rewriteFilterItems(fan.filters, from, to);
      if (fan.columns !== undefined) next.columns = renameInList(fan.columns, from, to);
    }
    const ready = asObj(fan.ready);
    if (ready && ready.tableId === tableId && ready.filters !== undefined) next.ready = { ...ready, filters: rewriteFilterItems(ready.filters, from, to) };
    config.fanOut = next;
  }
  if (!mapped) return { config: inv.config, input_mapping: inv.input_mapping };
  const pay = (v: Json): Json => rewritePayloadRowRefs(v, from, to);
  if (config) {
    for (const k of ['payload', 'input'] as const) if (config[k] !== undefined) config[k] = pay(config[k]);
    if (fan && asObj(config.fanOut) && (config.fanOut as Record<string, Json>).keyTemplate !== undefined) (config.fanOut as Record<string, Json>).keyTemplate = pay((config.fanOut as Record<string, Json>).keyTemplate);
  }
  config = config ?? null;
  return { config: config ?? inv.config, input_mapping: pay(inv.input_mapping) };
}

/** A create_row / update_row emitter that writes to the renamed table (`config.table` is its key): the keys of `config.mapping` are its columns. */
export function rewriteEmitterTarget(config: Json, tableKey: string, from: string, to: string): Json {
  const c = asObj(config);
  const mapping = c ? asObj(c.mapping) : null;
  if (!c || !mapping || c.table !== tableKey) return config;
  return { ...c, mapping: Object.fromEntries(Object.entries(mapping).map(([k, v]) => [k === from ? to : k, v])) };
}
