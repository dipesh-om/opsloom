import { FORM_KEY_RE, REPORT_KEY_RE, reservedKeyReason, ROLE_KEY_RE, RULE_KEY_RE, SYSTEM_COLUMN_KEYS, SYSTEM_ROLE_KEYS } from '@wb/types';
import { objectId } from './model.ts';
import type { ObjectKind, PackageModel, RenameEntry } from './model.ts';
import { buildRefGraph } from './refs.ts';
import type { RefEdge } from './refs.ts';
import { FileKeySchema } from './schemas/common.ts';
import { RENAME_KINDS } from './schemas/renames.ts';

type Any = any;
type At = (string | number)[];

export type RenameFailure = 'kind' | 'invalid' | 'missing' | 'exists' | 'system' | 'reserved' | 'status';
export type RenameResult = { ok: true; model: PackageModel; references: number } | { ok: false; reason: RenameFailure };

/** Kinds whose key is `parent.child`, and the parent they must keep. */
const QUALIFIED: ReadonlySet<string> = new Set(['column', 'state', 'transition', 'operation']);
const FUNCTION_KEY_RE = /^[a-z][a-z0-9_]{1,40}$/; // mirrors FUNCTION_KEY_RE of the server's functions.service
const PATTERNS: Record<string, RegExp> = { form: FORM_KEY_RE, role: ROLE_KEY_RE, rule: RULE_KEY_RE, report: REPORT_KEY_RE, function: FUNCTION_KEY_RE };
/**
 * The server's key rules for the new key (a column's or table's key is a physical name: lower case, 63 characters, no reserved word,
 * Postgres system column or generated prefix; the other kinds have their own patterns). The kinds the server has no stricter rule for
 * keep the file-key rule.
 */
function keyProblem(kind: string, k: string): 'invalid' | 'reserved' | null {
  if (kind === 'table' || kind === 'column') {
    const why = reservedKeyReason(kind, k);
    return why === null ? null : why === 'pattern' ? 'invalid' : 'reserved';
  }
  const re = PATTERNS[kind];
  if (re) return re.test(k) ? null : 'invalid';
  return FileKeySchema.safeParse(k).success ? null : 'invalid';
}
const bare = (key: string): string => key.slice(key.indexOf('.') + 1);

/** A copy of `obj` with the property `from` renamed to `to`, in the same position. */
function rekey<T>(obj: Record<string, T>, from: string, to: string): Record<string, T> {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k === from ? to : k, v]));
}

/** The value a file's `at` paths start from, in the (cloned) model. */
function rootOf(m: PackageModel, file: string): Any {
  const p = file.split('/');
  const name = (s: string | undefined): string => (s ?? '').replace(/\.(yaml|csv)$/, '');
  switch (p[0]) {
    case 'environments': return m.environments[name(p[1])];
    case 'forms': return m.forms[name(p[1])];
    case 'reports': return m.reports[name(p[1])];
    case 'tests': return m.accessTests[name(p[2])];
    case 'workspace':
      if (p[1] === 'settings.yaml') return m.settings;
      if (p[1] === 'attributes.yaml') return m.attributes;
      return m.roles[name(p[2])];
    case 'tables': {
      const b = m.tables[p[1]!];
      if (p[2] === 'table.yaml') return b?.table;
      if (p[2] === 'access.yaml') return b?.access;
      if (p[2] === 'views') return b?.views[name(p[3])];
      return b?.rows;
    }
    case 'workflows': {
      const b = m.workflows[p[1]!];
      if (p[2] === 'workflow.yaml') return b?.workflow;
      return (p[2] === 'transitions' ? b?.transitions : b?.samples)?.[name(p[3])];
    }
    case 'inflows': return p[2] === 'sync.yaml' ? m.inflows[p[1]!]?.sync : m.inflows[p[1]!]?.mapping;
    default: return undefined;
  }
}

/** The new id of an object the rename moves (the object itself, or one nested in it whose id carries its parent's key), else `undefined`. */
function mover(kind: string, from: string, to: string): (id: string) => string | undefined {
  const nested = kind === 'table' ? 'column' : kind === 'workflow' ? ['state', 'transition'] : kind === 'connector' ? 'operation' : undefined;
  const nestedKinds: string[] = nested === undefined ? [] : Array.isArray(nested) ? nested : [nested];
  return (id) => {
    if (id === `${kind}:${from}`) return `${kind}:${to}`;
    for (const k of nestedKinds) if (id.startsWith(`${k}:${from}.`)) return `${k}:${to}.${id.slice(k.length + from.length + 2)}`;
    return undefined;
  };
}

/** `values.<column>` of a commit effect and `columns.<column>` of an access test hold the key as a property name, not as a value. */
const isKeyEdge = (e: RefEdge): boolean => (e.at.length >= 2 && e.at[e.at.length - 2] === 'values' && typeof e.at.at(-1) === 'string') || (e.file.startsWith('tests/access/') && e.at.length === 2 && e.at[0] === 'columns');

function apply(root: Any, e: RefEdge, oldKey: string, newKey: string, kind: string): boolean {
  let parent = root;
  for (const s of e.at.slice(0, -1)) parent = parent?.[s];
  const last = e.at.at(-1)!;
  if (parent === undefined || parent === null) return false;
  const columnLike = kind === 'column' || kind === 'state' || kind === 'transition';
  if (isKeyEdge(e)) {
    if (!(String(last) in parent)) return false;
    const target = bare(newKey);
    const entries = Object.entries(parent).map(([k, v]) => [k === String(last) ? target : k, v] as const);
    for (const k of Object.keys(parent)) delete parent[k];
    for (const [k, v] of entries) parent[k] = v;
    return true;
  }
  const v = parent[last];
  if (typeof v !== 'string') return false;
  if (v === oldKey) parent[last] = newKey;
  else if (columnLike && v === bare(oldKey)) parent[last] = bare(newKey);
  else {
    // an environment schedule is `kind: key` (a workflow may add `.something` after its key)
    const m = e.file.startsWith('environments/') && e.at[0] === 'schedules' ? /^(\s*\w+\s*:\s*)([^.\s]+)(.*)$/.exec(v) : null;
    if (!m || m[2] !== oldKey) return false;
    parent[last] = `${m[1]}${newKey}${m[3]}`;
  }
  return true;
}

/** Keys whose string value is prose for people (a label, a description, a message), never an expression: a `row.x` in it is text. */
const PROSE_KEYS: ReadonlySet<string> = new Set(['label', 'description', 'name', 'title', 'message', 'help', 'hint', 'placeholder']);

/**
 * Rewrites, in place, `row.<via><from>` (`via` is a link column and a dot for one level of traversal) as a whole path segment inside any string of `value`
 * (a `{{row.x}}` template, a JSONLogic var, a scope, a `$.row.x` path); the same rule as the server's rewriteRefs. With `skipProse` (whole files that are mostly configuration), a string under a prose key
 * (label, description, message ...) is text and stays; the members of a form or a mapping are chosen by name, so those callers do not skip.
 */
export function rewriteRowText(value: Any, from: string, to: string, via = '', skipProse = false): void {
  const word = 'A-Za-z0-9_';
  const lead = String.raw`(?:(?<=\$\.)|(?<![` + word + String.raw`.$]))`;
  const tail = `(?![${word}])`;
  const re = new RegExp(lead + 'row\\.' + via.replaceAll('.', '\\.') + from + tail, 'g');
  const walk = (v: Any): Any => {
    if (typeof v === 'string') return v.includes('row.') ? v.replace(re, `row.${via}${to}`) : v;
    if (Array.isArray(v)) {
      v.forEach((x, i) => (v[i] = walk(x)));
      return v;
    }
    if (v !== null && typeof v === 'object') {
      for (const k of Object.keys(v)) if (!(skipProse && PROSE_KEYS.has(k) && typeof v[k] === 'string')) v[k] = walk(v[k]);
    }
    return v;
  };
  walk(value);
}

/** The form members that hold expressions or templates over the row (a field's prefill and conditions, a section's condition, an action's `when` and inputs). */
/** Inside a field's `rules`: the computed expression, the display template and path, and a verification field's input templates (all over the row). */
const FORM_RULE_KEYS: ReadonlySet<string> = new Set(['expression', 'text', 'path', 'inputs']);
const FORM_TEXT_KEYS: ReadonlySet<string> = new Set(['prefill', 'visible_if', 'required_if', 'read_only_if', 'when', 'inputs']);

/** The templates of a function's bindings (`expr`, `filters[].value`) are rendered against the form root, which includes `row`. */
function rewriteBindingTemplates(fn: Any, from: string, to: string): void {
  if (fn === null || typeof fn !== 'object' || !Array.isArray(fn.bindings)) return;
  for (const b of fn.bindings) {
    if (b === null || typeof b !== 'object') continue;
    const holder = { expr: b.expr, values: Array.isArray(b.filters) ? b.filters.map((f: Any) => f?.value) : [] };
    rewriteRowText(holder, from, to);
    if (b.expr !== undefined) b.expr = holder.expr;
    if (Array.isArray(b.filters)) b.filters.forEach((f: Any, i: number) => f !== null && typeof f === 'object' && f.value !== undefined && (f.value = holder.values[i]));
  }
}

/** `row.<from>` inside the form members that read the row; a label or a description that happens to say `row.x` is text, not a reference. */
function rewriteFormText(value: Any, from: string, to: string): void {
  if (Array.isArray(value)) {
    for (const x of value) rewriteFormText(x, from, to);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const k of Object.keys(value)) {
    if (FORM_TEXT_KEYS.has(k)) {
      const holder = { v: value[k] };
      rewriteRowText(holder, from, to);
      value[k] = holder.v;
    } else if (k === 'rules' && value[k] !== null && typeof value[k] === 'object' && !Array.isArray(value[k])) {
      // a field's computed expression and display template read the row; its options and the rest are not references
      const rules = value[k];
      for (const rk of Object.keys(rules)) {
        if (FORM_RULE_KEYS.has(rk)) {
          const holder = { v: rules[rk] };
          rewriteRowText(holder, from, to);
          rules[rk] = holder.v;
        } else {
          if (rk === 'function') rewriteBindingTemplates(rules[rk], from, to);
          rewriteFormText(rules[rk], from, to);
        }
      }
    } else rewriteFormText(value[k], from, to);
  }
}

/**
 * `rules.link_filter` of a link field to `tableKey`: JSONLogic over that table's row, so a bare `{var: <from>}` follows
 * (`form.<field>` reads the form). The target is `rules.table`, or, when the field is bound without one, the table its column links to.
 * Applies to a form of any table (`formTable` is the form's own).
 */
function rewriteLinkFilters(value: Any, m: PackageModel, formTable: string | null, tableKey: string, from: string, to: string): void {
  const linksHere = (field: Any): boolean => {
    const t = field.rules.table;
    if (t !== undefined) return t === tableKey;
    // the column may already carry its new key (the reference graph ran first), or still the old one
    const col = typeof field.column === 'string' && formTable ? m.tables[formTable]?.table.columns.find((c) => c.key === field.column || (formTable === tableKey && field.column === to && c.key === from)) : undefined;
    return col?.link?.table === tableKey;
  };
  const head = (p: string): string => (p === from || p.startsWith(`${from}.`) ? to + p.slice(from.length) : p);
  const filter = (e: Any): Any => {
    if (Array.isArray(e)) return e.map(filter);
    if (e === null || typeof e !== 'object') return e;
    const keys = Object.keys(e);
    if (keys.length === 1 && keys[0] === 'var') {
      const a = e.var;
      if (typeof a === 'string') return { var: a.startsWith('form.') ? a : head(a) };
      if (Array.isArray(a) && typeof a[0] === 'string') return { var: [a[0].startsWith('form.') ? a[0] : head(a[0]), ...a.slice(1)] };
      return e;
    }
    return Object.fromEntries(Object.entries(e).map(([k, x]) => [k, filter(x)]));
  };
  const walk = (v: Any): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v === null || typeof v !== 'object') return;
    const rules = v.rules;
    if (rules && typeof rules === 'object' && rules.link_filter !== undefined && linksHere(v)) rules.link_filter = filter(rules.link_filter);
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(value);
}

/** In every filter (and OR-group) of `items` on `column`, the value `from` becomes `to` (a state key a view filters the status column on). */
function rewriteFilterValue(items: Any, column: string, from: string, to: string): void {
  if (!Array.isArray(items)) return;
  for (const it of items) {
    if (it === null || typeof it !== 'object') continue;
    if (Array.isArray(it.any)) rewriteFilterValue(it.any, column, from, to);
    if (it.column !== column) continue;
    if (it.value === from) it.value = to;
    else if (Array.isArray(it.value)) it.value = it.value.map((v: Any) => (v === from ? to : v));
  }
}

/**
 * Renames one object of the package: its key, its folder or file (render derives those from the record keys) and every reference the reference
 * graph reads to it, then appends `{kind, from, to}` to the journal (never sorted). `from` and `to` are keys (`vehicles.puc`, `car_drop.pending_receive`,
 * `crm.search_lead` for the kinds with a parent). The input model is not changed. References the graph does not read (an expression, a template
 * string) are not followed.
 */
export function renameInModel(model: PackageModel, kind: string, from: string, to: string): RenameResult {
  if (!(RENAME_KINDS as readonly string[]).includes(kind)) return { ok: false, reason: 'kind' };
  const qualified = QUALIFIED.has(kind);
  const [fromParent, fromChild] = qualified ? [from.slice(0, Math.max(from.indexOf('.'), 0)), bare(from)] : ['', from];
  const [toParent, toChild] = qualified ? [to.slice(0, Math.max(to.indexOf('.'), 0)), bare(to)] : ['', to];
  if (qualified && (!from.includes('.') || fromParent === '' || fromChild === '')) return { ok: false, reason: 'missing' };
  const nodes = buildRefGraph(model).nodes;
  const id = objectId(kind as ObjectKind, from);
  if ((kind === 'column' && (SYSTEM_COLUMN_KEYS as readonly string[]).includes(fromChild)) || (kind === 'role' && (SYSTEM_ROLE_KEYS as readonly string[]).includes(from))) return { ok: false, reason: 'system' };
  if (!nodes.has(id)) return { ok: false, reason: 'missing' };
  if (qualified && (!to.includes('.') || toParent !== fromParent)) return { ok: false, reason: 'invalid' };
  const problem = keyProblem(kind, qualified ? toChild : to);
  if (problem) return { ok: false, reason: problem };
  if (nodes.has(objectId(kind as ObjectKind, to))) return { ok: false, reason: 'exists' };
  // the status column of a bound workflow holds state keys and is read as `row._status`: the server refuses to rename it, so does the package
  if (kind === 'column' && Object.values(model.workflows).some((w) => w.workflow.bindings.some((x) => x.table === fromParent && x.statusColumn === fromChild))) return { ok: false, reason: 'status' };
  // a column of type status is the same thing before any workflow is bound to it
  if (kind === 'column' && model.tables[fromParent]?.table.columns.some((c) => c.key === fromChild && (c.type as string) === 'status')) return { ok: false, reason: 'status' };

  const m: PackageModel = structuredClone(model);
  const moved = mover(kind, from, to);
  const done = new Set<string>();
  let references = 0;
  for (const e of buildRefGraph(m).edges) {
    const target = moved(e.to);
    if (target === undefined) continue;
    const at: At = e.at;
    const once = `${e.file}\u0000${JSON.stringify(at)}`;
    if (done.has(once)) continue;
    done.add(once);
    if (apply(rootOf(m, e.file), e, e.to.slice(e.to.indexOf(':') + 1), target.slice(target.indexOf(':') + 1), e.to.slice(0, e.to.indexOf(':')))) references++;
  }

  // text the graph does not read: `row.<column>` in the table's own files (never its data rows) and in the workflows bound to it
  if (kind === 'column') {
    const b = m.tables[fromParent];
    if (b) for (const part of [b.table, b.access, ...Object.values(b.views)]) rewriteRowText(part, fromChild, toChild, '', true);
    for (const f of Object.values(m.forms)) {
      if (f.table === fromParent) rewriteFormText(f, fromChild, toChild);
      rewriteLinkFilters(f, m, f.table ?? null, fromParent, fromChild, toChild);
    }
    // another table reaches the column through a link column: `row.<link>.<key>` in its scopes, views and table file
    for (const ob of Object.values(m.tables)) {
      for (const c of ob.table.columns) {
        if (c.link?.table !== fromParent) continue;
        for (const part of [ob.table, ob.access, ...Object.values(ob.views)]) rewriteRowText(part, fromChild, toChild, `${c.key}.`, true);
      }
    }
    for (const w of Object.values(m.workflows)) {
      if (!w.workflow.bindings.some((x) => x.table === fromParent)) continue;
      rewriteRowText(w.workflow, fromChild, toChild, '', true);
      for (const t of Object.values(w.transitions)) rewriteRowText(t, fromChild, toChild, '', true);
    }
  }
  if (kind === 'state') {
    for (const bind of m.workflows[fromParent]?.workflow.bindings ?? []) {
      // the status column lists the states as choices (the export writes them); the choice follows the state key, its label stays
      const col = m.tables[bind.table]?.table.columns.find((c) => c.key === bind.statusColumn);
      const choices = (col?.options as { choices?: { value: string }[] } | undefined)?.choices;
      for (const ch of choices ?? []) if (ch.value === fromChild) ch.value = toChild;
      for (const v of Object.values(m.tables[bind.table]?.views ?? {})) rewriteFilterValue(v.filters, bind.statusColumn, fromChild, toChild);
    }
  }

  switch (kind) {
    case 'table':
      m.tables = rekey(m.tables, from, to);
      m.tables[to]!.table.key = to;
      break;
    case 'column': {
      const b = m.tables[fromParent]!;
      b.table.columns.find((c) => c.key === fromChild)!.key = toChild;
      if (b.rows) b.rows.rows = b.rows.rows.map((r) => (fromChild in r ? rekey(r as Record<string, never>, fromChild, toChild) : r)) as typeof b.rows.rows;
      break;
    }
    case 'workflow':
      m.workflows = rekey(m.workflows, from, to);
      m.workflows[to]!.workflow.workflow.key = to;
      break;
    case 'state':
      m.workflows[fromParent]!.workflow.states.find((s) => s.key === fromChild)!.key = toChild;
      break;
    case 'transition': {
      const b = m.workflows[fromParent]!;
      b.transitions = rekey(b.transitions, fromChild, toChild);
      b.transitions[toChild]!.key = toChild;
      break;
    }
    case 'role':
      m.roles = rekey(m.roles, from, to);
      m.roles[to]!.key = to;
      break;
    case 'form':
      m.forms = rekey(m.forms, from, to);
      m.forms[to]!.key = to;
      break;
    case 'function':
      m.functions = rekey(m.functions, from, to);
      m.functions[to]!.meta.key = to;
      break;
    case 'rule':
      m.rules = rekey(m.rules, from, to);
      m.rules[to]!.rule.key = to;
      break;
    case 'report':
      m.reports = rekey(m.reports, from, to);
      m.reports[to]!.key = to;
      break;
    case 'connector':
      m.connectors = rekey(m.connectors, from, to);
      m.connectors[to]!.connector.key = to;
      break;
    case 'operation': {
      const b = m.connectors[fromParent]!;
      b.operations = rekey(b.operations, fromChild, toChild);
      b.operations[toChild]!.key = toChild;
      break;
    }
  }
  const entry: RenameEntry = { kind: kind as RenameEntry['kind'], from, to };
  m.renames = [...m.renames, entry];
  return { ok: true, model: m, references };
}
