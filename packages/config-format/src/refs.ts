import { SYSTEM_COLUMN_KEYS, SYSTEM_ROLE_KEYS } from '@wb/types';
import { rowsPathFor } from './layout.ts';
import { objectId } from './model.ts';
import type { PackageModel } from './model.ts';

/** One reference, from a field of a file to the object it names (which may not exist). */
export interface RefEdge {
  /** the object that owns the file: `workflow:car_handover` for any of its transitions */
  from: string;
  /** the referenced object: `column:vehicles.puc_expiry`, `function:odo_check`, `operation:crm.search_lead`, `rows:fee_schemes.slab_a` */
  to: string;
  /** where the reference is written, relative to the object's folder: `transitions/receive.checks[0].function.functionId` */
  via: string;
  /** the file path inside the package */
  file: string;
  /** the field path inside the file */
  at: (string | number)[];
}

export interface RefGraph {
  /** every object that exists in the package */
  nodes: Set<string>;
  /** every reference, resolved or not (`to` is in `nodes` when it resolves) */
  edges: RefEdge[];
  usedBy(id: string): string[];
  uses(id: string): string[];
}

type Any = any;
type At = (string | number)[];

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const SYSTEM_COLUMNS: readonly string[] = SYSTEM_COLUMN_KEYS;

/** Formats a field path: numbers as `[n]`, names as `.name`. */
function formatAt(at: At): string {
  return at.map((s) => (typeof s === 'number' ? `[${s}]` : `.${s}`)).join('');
}

/** The path of the file relative to its object's folder, without `.yaml`: `tables/t/views/v.yaml` -> `views/v`, `forms/f.yaml` -> `f`. */
function viaBase(file: string): string {
  const parts = file.replace(/\.(yaml|csv|js)$/, '').split('/');
  if (['tables', 'workflows', 'functions', 'rules', 'connectors', 'inflows'].includes(parts[0]!)) return parts.slice(2).join('/');
  if (parts[0] === 'workspace' || parts[0] === 'tests') return parts.slice(1).join('/');
  return parts.slice(1).join('/') || parts[0]!;
}

/** Every object that exists in the package. */
function collectNodes(m: PackageModel): Set<string> {
  const nodes = new Set<string>();
  const add = (kind: Parameters<typeof objectId>[0], key: string): void => void nodes.add(objectId(kind, key));
  add('settings', 'workspace');
  for (const x of m.settings.modules) add('module', x.key);
  for (const r of SYSTEM_ROLE_KEYS) add('role', r);
  for (const k of Object.keys(m.roles)) add('role', k);
  for (const a of m.attributes) add('attribute', a.key);
  for (const [t, b] of Object.entries(m.tables)) {
    add('table', t);
    add('tableAccess', t);
    for (const c of SYSTEM_COLUMNS) add('column', `${t}.${c}`);
    for (const c of b.table.columns) add('column', `${t}.${c.key}`);
    for (const v of Object.keys(b.views)) add('view', `${t}.${v}`);
    const rowKey = b.table.rowKey;
    if (rowKey !== undefined) for (const r of b.rows?.rows ?? []) if (typeof r[rowKey] === 'string' || typeof r[rowKey] === 'number') add('rows', `${t}.${r[rowKey]}`);
  }
  for (const [w, b] of Object.entries(m.workflows)) {
    add('workflow', w);
    for (const s of b.workflow.states) add('state', `${w}.${s.key}`);
    for (const t of Object.keys(b.transitions)) add('transition', `${w}.${t}`);
  }
  for (const k of Object.keys(m.forms)) add('form', k);
  for (const k of Object.keys(m.functions)) add('function', k);
  for (const k of Object.keys(m.rules)) add('rule', k);
  for (const k of Object.keys(m.reports)) add('report', k);
  for (const [c, b] of Object.entries(m.connectors)) {
    add('connector', c);
    for (const o of Object.keys(b.operations)) add('operation', `${c}.${o}`);
  }
  for (const k of Object.keys(m.inflows)) add('inflow', k);
  for (const k of Object.keys(m.accessTests)) add('accessTest', k);
  for (const k of Object.keys(m.environments)) add('environment', k);
  return nodes;
}

/** Walks every referencing field of every file of the model. */
function collectEdges(m: PackageModel): RefEdge[] {
  const edges: RefEdge[] = [];
  let owner = '';
  let file = '';
  const ref = (to: string, at: At): void => void edges.push({ from: owner, to, via: viaBase(file) + formatAt(at), file, at });

  const tableOf = (t: string): Any => m.tables[t]?.table;
  const hasColumn = (t: string, c: string): boolean => SYSTEM_COLUMNS.includes(c) || !!tableOf(t)?.columns.some((x: Any) => x.key === c);
  const linkTarget = (t: string, col: string): string | undefined => tableOf(t)?.columns.find((x: Any) => x.key === col)?.link?.table;

  /** A column key of one of `tables` (the first that has it; the first table when none does, so the miss is reported against it). */
  const column = (tables: readonly string[], c: unknown, at: At): void => {
    if (typeof c !== 'string' || c === '' || tables.length === 0) return;
    const t = tables.find((x) => hasColumn(x, c)) ?? tables[0]!;
    ref(objectId('column', `${t}.${c}`), at);
  };
  /** A `table.column` path. */
  const columnPath = (p: unknown, at: At): void => {
    if (typeof p !== 'string') return;
    const i = p.indexOf('.');
    if (i < 0) ref(objectId('table', p), at);
    else ref(objectId('column', p), at);
  };
  const table = (t: unknown, at: At): void => {
    if (typeof t === 'string' && t !== '') ref(objectId('table', t), at);
  };
  const role = (r: unknown, at: At): void => {
    if (typeof r === 'string' && r !== '') ref(objectId('role', r), at);
  };
  const roles = (rs: unknown, at: At): void => {
    if (Array.isArray(rs)) rs.forEach((r, i) => role(r, [...at, i]));
  };
  const fn = (key: unknown, at: At): void => {
    if (typeof key === 'string') ref(objectId('function', key), at);
  };
  const rule = (key: unknown, at: At): void => {
    if (typeof key === 'string') ref(objectId('rule', key), at);
  };
  const form = (key: unknown, at: At): void => {
    if (typeof key === 'string' && key !== '') ref(objectId('form', key), at);
  };
  const operation = (op: unknown, at: At): void => {
    if (typeof op === 'string' && op !== '') ref(objectId('operation', op), at);
  };
  const state = (wf: string, s: unknown, at: At): void => {
    if (typeof s === 'string' && s !== '') ref(objectId('state', `${wf}.${s}`), at);
  };
  // the workflows bound to each table, in key order: a fire_transition effect's key belongs to one of them, as the engine resolves it
  // (publish and runtime pick the bound workflow that defines the key)
  const boundTo = new Map<string, string[]>();
  for (const [w, b] of Object.entries(m.workflows).sort(([x], [y]) => cmp(x, y)))
    for (const x of (b.workflow as Any).bindings ?? []) if (typeof x?.table === 'string') boundTo.set(x.table, [...(boundTo.get(x.table) ?? []), w]);
  /** The bound workflow of `table` that defines `key`, else the first bound one (the ref then stays unresolved), else none. */
  const firedWorkflowOf = (table: unknown, key: unknown): string | undefined => {
    const list = typeof table === 'string' ? (boundTo.get(table) ?? []) : [];
    return list.find((w) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(m.workflows[w]?.transitions ?? {}, key)) ?? list[0];
  };
  const transition = (wf: string, t: unknown, at: At): void => {
    if (typeof t === 'string' && t !== '') ref(objectId('transition', `${wf}.${t}`), at);
  };

  /** Filter items (clauses and OR-groups) over the columns of `tables`. Qualified refs (`alias.col`) are the join's and are not followed. */
  const filters = (items: unknown, at: At, tables: readonly string[]): void => {
    if (!Array.isArray(items)) return;
    items.forEach((it: Any, i) => {
      if (it && Array.isArray(it.any)) it.any.forEach((c: Any, j: number) => plain(c?.column, [...at, i, 'any', j, 'column'], tables));
      else plain(it?.column, [...at, i, 'column'], tables);
    });
  };
  const plain = (c: unknown, at: At, tables: readonly string[]): void => {
    if (typeof c === 'string' && !c.includes('.')) column(tables, c, at);
  };

  const binding = (b: Any, at: At): void => {
    const tables: string[] = [];
    if (typeof b.table === 'string') {
      table(b.table, [...at, 'table']);
      tables.push(b.table);
      // a lookup by `id` is a read of the row itself (the server binding resolves it, `binding-resolver.ts`): `id` is not a column key
      if (!(b.kind === 'lookup' && b.column === 'id')) column(tables, b.column, [...at, 'column']);
      filters(b.filters, [...at, 'filters'], tables);
      plain(b.sort?.column, [...at, 'sort', 'column'], tables);
    }
    if (Array.isArray(b.tables)) b.tables.forEach((t: unknown, i: number) => table(t, [...at, 'tables', i]));
  };
  const fnRef = (f: Any, at: At): void => {
    if (!f) return;
    fn(f.functionId, [...at, 'functionId']);
    (f.bindings ?? []).forEach((b: Any, i: number) => binding(b, [...at, 'bindings', i]));
  };
  const namedChecks = (checks: unknown, at: At): void => {
    if (Array.isArray(checks)) checks.forEach((c: Any, i) => c?.function && fnRef(c.function, [...at, i, 'function']));
  };
  /** Rule input sources: `{column}`, `{previous}` (a row check's value before the write), `{link, column}`; the rest read the run, the actor, calls or constants. */
  const ruleInputs = (inputs: Any, at: At, tables: readonly string[]): void => {
    if (!inputs) return;
    for (const [name, src] of Object.entries<Any>(inputs)) {
      if (src && typeof src.link === 'string') {
        column(tables, src.link, [...at, name, 'link']);
        const t = tables.map((x) => linkTarget(x, src.link)).find((x) => x !== undefined);
        if (t !== undefined) column([t], src.column, [...at, name, 'column']);
      } else if (src && typeof src.column === 'string') column(tables, src.column, [...at, name, 'column']);
      else if (src && typeof src.previous === 'string') column(tables, src.previous, [...at, name, 'previous']);
    }
  };
  const mappingTargets = (map: Any, at: At, tables: readonly string[]): void => {
    if (!map) return;
    for (const [k, t] of Object.entries<Any>(map)) if (t && typeof t.column === 'string') column(tables, t.column, [...at, k, 'column']);
  };
  const commitEffects = (wf: string, effects: unknown, at: At, tables: readonly string[]): void => {
    if (!Array.isArray(effects)) return;
    const one = (e: Any, a: At): void => {
      const et = typeof e.table === 'string' && e.table !== '' ? [e.table] : [];
      table(e.table, [...a, 'table']);
      // the engine fires the key on the target row's run, so it belongs to a workflow bound to the effect's table (this workflow when none is)
      if (e.kind === 'fire_transition') transition(firedWorkflowOf(e.table, e.transitionKey) ?? wf, e.transitionKey, [...a, 'transitionKey']);
      for (const k of Object.keys(e.values ?? {})) column(et, k, [...a, 'values', k]);
      if (e.target?.linkColumn !== undefined) column(tables, e.target.linkColumn, [...a, 'target', 'linkColumn']);
      if (e.target?.lookup?.column !== undefined) column(et, e.target.lookup.column, [...a, 'target', 'lookup', 'column']);
      // a for_each has no table of its own: its inner effect is the one that names a table and a transition
      if (e.kind === 'for_each' && e.effect !== null && typeof e.effect === 'object') one(e.effect, [...a, 'effect']);
    };
    effects.forEach((e: Any, i) => one(e, [...at, i]));
  };

  // ---- workspace ----
  file = 'workspace/settings.yaml';
  owner = objectId('settings', 'workspace');
  roles(m.settings.defaultRoleKeys, ['defaultRoleKeys']);
  roles(m.settings.mfaRequiredRoles, ['mfaRequiredRoles']);

  file = 'workspace/attributes.yaml';
  m.attributes.forEach((a, i) => {
    owner = objectId('attribute', a.key);
    if (a.source) {
      table(a.source.table, [i, 'source', 'table']);
      column([a.source.table], a.source.labelColumn, [i, 'source', 'labelColumn']);
    }
  });

  for (const [k, r] of Object.entries(m.roles)) {
    file = `workspace/roles/${k}.yaml`;
    owner = objectId('role', k);
    (r.moduleAccess ?? []).forEach((a, i) => ref(objectId('module', a.module), ['moduleAccess', i, 'module']));
  }

  for (const [k, e] of Object.entries(m.environments)) {
    file = `environments/${k}.yaml`;
    owner = objectId('environment', k);
    (e.mocks ?? []).forEach((x, i) => operation(x.operation, ['mocks', i, 'operation']));
    (e.schedules ?? []).forEach((s, i) => {
      const [kind = '', key = ''] = s.split(':').map((x) => x.trim());
      if (kind === 'workflow') {
        const [wf = '', invoker] = key.split('.');
        ref(objectId('workflow', wf), ['schedules', i]);
        const has = m.workflows[wf]?.workflow;
        // an invoker is no object of the graph, so only one the workflow lacks is an edge: it is unresolved, and lint names the entry
        if (has && has.status !== 'draft-only' && !(has.invokers ?? []).some((x) => x.key === invoker)) ref(`invoker:${key}`, ['schedules', i]);
      } else if (kind === 'inflow') ref(objectId('inflow', key), ['schedules', i]);
      else if (kind === 'report') ref(objectId('report', key), ['schedules', i]);
    });
  }

  // ---- tables ----
  for (const [t, b] of Object.entries(m.tables)) {
    const tbl = b.table as Any;
    owner = objectId('table', t);
    file = `tables/${t}/table.yaml`;
    ref(objectId('module', tbl.module), ['module']);
    if (tbl.titleColumn) column([t], tbl.titleColumn, ['titleColumn']);
    if (tbl.rowKey) column([t], tbl.rowKey, ['rowKey']);
    form(tbl.settings?.createForm, ['settings', 'createForm']);
    form(tbl.settings?.editForm, ['settings', 'editForm']);
    tbl.settings?.recordLayout?.sections?.forEach((s: Any, i: number) => s.fields?.forEach((f: unknown, j: number) => column([t], f, ['settings', 'recordLayout', 'sections', i, 'fields', j])));
    column([t], tbl.settings?.countPills?.column, ['settings', 'countPills', 'column']);
    tbl.settings?.relatedViews?.forEach((rv: Any, i: number) => {
      const a: At = ['settings', 'relatedViews', i];
      if (rv.source?.kind === 'link') {
        columnPath(rv.source.linkColumn, [...a, 'source', 'linkColumn']);
        const related = typeof rv.source.linkColumn === 'string' ? rv.source.linkColumn.split('.')[0] : undefined;
        if (related) {
          column([related], rv.source.groupBy, [...a, 'source', 'groupBy']);
          rv.columns?.forEach((c: unknown, j: number) => column([related], c, [...a, 'columns', j]));
          filters(rv.filters, [...a, 'filters'], [related]);
        }
      } else if (rv.source?.kind === 'step') column([t], rv.source.statusColumn, [...a, 'source', 'statusColumn']);
    });
    const bd = tbl.settings?.birthdayRule;
    if (bd) {
      for (const f of ['dobColumn', 'schemeColumn', 'contactColumn', 'nameColumn']) column([t], bd[f], ['settings', 'birthdayRule', f]);
      filters(bd.eligible, ['settings', 'birthdayRule', 'eligible'], [t]);
    }
    tbl.columns.forEach((c: Any, i: number) => {
      const a: At = ['columns', i];
      if (c.link) table(c.link.table, [...a, 'link', 'table']);
      if (c.statusWorkflow) ref(objectId('workflow', c.statusWorkflow), [...a, 'statusWorkflow']);
      if (c.calc) {
        rule(c.calc.rule, [...a, 'calc', 'rule']);
        ruleInputs(c.calc.inputs, [...a, 'calc', 'inputs'], [t]);
        column([t], c.calc.asOf?.column, [...a, 'calc', 'asOf', 'column']);
      }
    });
    tbl.checks?.forEach((c: Any, i: number) => {
      const a: At = ['checks', i];
      rule(c.rule, [...a, 'rule']);
      ruleInputs(c.inputs, [...a, 'inputs'], [t]);
      c.columns?.forEach((x: unknown, j: number) => column([t], x, [...a, 'columns', j]));
    });

    owner = objectId('tableAccess', t);
    file = `tables/${t}/access.yaml`;
    b.access.grants.forEach((g, i) => role(g.role, ['grants', i, 'role']));
    b.access.columns.forEach((c, i) => {
      column([t], c.column, ['columns', i, 'column']);
      role(c.role, ['columns', i, 'role']);
    });

    for (const [v, view] of Object.entries(b.views)) {
      owner = objectId('view', `${t}.${v}`);
      file = `tables/${t}/views/${v}.yaml`;
      filters(view.filters, ['filters'], [t]);
      view.sorts.forEach((s: Any, i: number) => column([t], s.column, ['sorts', i, 'column']));
      view.columns.forEach((c: Any, i: number) => column([t], c.key, ['columns', i, 'key']));
      column([t], view.groupBy, ['groupBy']);
    }

    // config rows: a link cell names the row key of a row of the linked config table
    if (tbl.data === 'config' && tbl.rowKey && b.rows) {
      const linkCols = tbl.columns.filter((c: Any) => c.link && m.tables[c.link.table]?.table.data === 'config');
      file = rowsPathFor(t, tbl.columns.length, b.rows.rows.length);
      b.rows.rows.forEach((r, i) => {
        owner = objectId('rows', `${t}.${r[tbl.rowKey]}`);
        for (const c of linkCols) {
          const v = r[c.key];
          const keys = Array.isArray(v) ? v : [v];
          keys.forEach((x, j) => {
            if (typeof x === 'string' || typeof x === 'number') ref(objectId('rows', `${c.link.table}.${x}`), Array.isArray(v) ? ['rows', i, c.key, j] : ['rows', i, c.key]);
          });
        }
      });
    }
  }

  // ---- workflows ----
  for (const [w, b] of Object.entries(m.workflows)) {
    const wf = b.workflow as Any;
    const tables: string[] = wf.bindings.map((x: Any) => x.table);
    owner = objectId('workflow', w);
    file = `workflows/${w}/workflow.yaml`;
    form(wf.version.startFormKey, ['version', 'startFormKey']);
    namedChecks(wf.version.startChecks, ['version', 'startChecks']);
    commitEffects(w, wf.version.startEffects, ['version', 'startEffects'], tables);
    wf.bindings.forEach((x: Any, i: number) => {
      table(x.table, ['bindings', i, 'table']);
      column([x.table], x.statusColumn, ['bindings', i, 'statusColumn']);
      namedChecks(x.startChecks, ['bindings', i, 'startChecks']);
      commitEffects(w, x.startEffects, ['bindings', i, 'startEffects'], [x.table]);
    });
    wf.timers.forEach((x: Any, i: number) => {
      state(w, x.stateKey, ['timers', i, 'stateKey']);
      transition(w, x.transitionKey, ['timers', i, 'transitionKey']);
      roles(x.roles, ['timers', i, 'roles']);
    });
    wf.emitters.forEach((x: Any, i: number) => {
      state(w, x.stateKey, ['emitters', i, 'stateKey']);
      transition(w, x.transitionKey, ['emitters', i, 'transitionKey']);
      transition(w, x.onFailure?.fireTransition, ['emitters', i, 'onFailure', 'fireTransition']);
      mappingTargets(x.writeBack, ['emitters', i, 'writeBack'], tables);
      if (x.transform) fnRef(x.transform, ['emitters', i, 'transform']);
      if (x.target === 'connector') operation(x.config?.operation, ['emitters', i, 'config', 'operation']);
    });
    wf.invokers.forEach((x: Any, i: number) => {
      transition(w, x.signalTransition, ['invokers', i, 'signalTransition']);
      table(x.table, ['invokers', i, 'table']);
    });
    wf.access.grants.forEach((g: Any, i: number) => role(g.role, ['access', 'grants', i, 'role']));
    wf.stateLocks.forEach((l: Any, i: number) => {
      state(w, l.state, ['stateLocks', i, 'state']);
      columnPath(l.column, ['stateLocks', i, 'column']);
    });

    for (const [t, tr] of Object.entries(b.transitions)) {
      file = `workflows/${w}/transitions/${t}.yaml`;
      const x = tr as Any;
      state(w, x.fromStateKey, ['fromStateKey']);
      state(w, x.toStateKey, ['toStateKey']);
      form(x.formKey, ['formKey']);
      roles(x.allowedRoles, ['allowedRoles']);
      roles(x.escalationRoles, ['escalationRoles']);
      namedChecks(x.checks, ['checks']);
      x.preCalls.forEach((p: Any, i: number) => operation(p.operation, ['preCalls', i, 'operation']));
      x.transforms.forEach((tf: Any, i: number) => {
        const a: At = ['transforms', i];
        if (tf.function) fnRef(tf.function, [...a, 'function']);
        if (tf.rule !== undefined) {
          rule(tf.rule, [...a, 'rule']);
          ruleInputs(tf.inputs, [...a, 'inputs'], tables);
          column(tables, tf.asOf?.column, [...a, 'asOf', 'column']);
        }
        mappingTargets(tf.map, [...a, 'map'], tables);
      });
      mappingTargets(x.mappings, ['mappings'], tables);
      commitEffects(w, x.commitEffects, ['commitEffects'], tables);
      transition(w, x.onPrecheckFailure?.fireTransition, ['onPrecheckFailure', 'fireTransition']);
    }
    for (const [s, sample] of Object.entries(b.samples)) {
      file = `workflows/${w}/samples/${s}.yaml`;
      transition(w, sample.transition, ['transition']);
      roles((sample.actor as Any)?.roles, ['actor', 'roles']);
    }
  }

  // ---- forms ----
  for (const [k, f] of Object.entries(m.forms)) {
    owner = objectId('form', k);
    file = `forms/${k}.yaml`;
    table(f.table, ['table']);
    const tables = f.table ? [f.table] : [];
    const fields = (list: Any[], at: At): void =>
      list.forEach((x, i) => {
        column(tables, x.column, [...at, i, 'column']);
        // a computed field's pinned Function reads columns through its bindings (a binding names its own table)
        if (x.rules?.function) fnRef(x.rules.function, [...at, i, 'rules', 'function']);
        if (x.fields) fields(x.fields, [...at, i, 'fields']);
      });
    f.sections.forEach((s: Any, i: number) => fields(s.fields ?? [], ['sections', i, 'fields']));
    f.actions.forEach((a: Any, i: number) => operation(a.operation, ['actions', i, 'operation']));
  }

  // ---- reports ----
  for (const [k, r] of Object.entries(m.reports)) {
    owner = objectId('report', k);
    file = `reports/${k}.yaml`;
    const def = r.definition as Any;
    const src: string[] = typeof def.source?.table === 'string' ? [def.source.table] : [];
    table(def.source?.table, ['definition', 'source', 'table']);
    if (def.source?.kind === 'state_time') column(src, def.source.statusColumn, ['definition', 'source', 'statusColumn']);
    def.joins?.forEach((j: Any, i: number) => j.from === 'source' && column(src, j.link, ['definition', 'joins', i, 'link']));
    plain(def.atTimeOf, ['definition', 'atTimeOf'], src);
    filters(def.filters, ['definition', 'filters'], src);
    def.dimensions?.forEach((d: Any, i: number) => plain(d.ref, ['definition', 'dimensions', i, 'ref'], src));
    def.measures?.forEach((x: Any, i: number) => {
      plain(x.ref, ['definition', 'measures', i, 'ref'], src);
      filters(x.where, ['definition', 'measures', i, 'where'], src);
    });
    r.access?.grants.forEach((g, i) => role(g.role, ['access', 'grants', i, 'role']));
    r.access?.overrides.forEach((o, i) => role(o.role, ['access', 'overrides', i, 'role']));
  }

  // ---- inflows ----
  for (const [k, b] of Object.entries(m.inflows)) {
    owner = objectId('inflow', k);
    file = `inflows/${k}/sync.yaml`;
    table(b.sync.table, ['table']);
    const tables = [b.sync.table];
    if (b.sync.upsertKey) column(tables, b.sync.upsertKey, ['upsertKey']);
    file = `inflows/${k}/mapping.yaml`;
    b.mapping.mapping.forEach((e: Any, i: number) => {
      column(tables, e.column, ['mapping', i, 'column']);
      const tf = e.transform;
      if (!tf) return;
      if (tf.functionId !== undefined) fnRef(tf, ['mapping', i, 'transform']);
      else if (tf.rule !== undefined) {
        rule(tf.rule, ['mapping', i, 'transform', 'rule']);
        ruleInputs(tf.inputs, ['mapping', i, 'transform', 'inputs'], tables);
      }
    });
  }

  // ---- access tests ----
  for (const [k, a] of Object.entries(m.accessTests)) {
    owner = objectId('accessTest', k);
    file = `tests/access/${k}.yaml`;
    role(a.role, ['role']);
    table(a.table, ['table']);
    for (const c of Object.keys(a.columns ?? {})) column([a.table], c, ['columns', c]);
  }

  return edges;
}

/** Builds the graph of every key reference in the package (spec §4.5). */
export function buildRefGraph(m: PackageModel): RefGraph {
  const nodes = collectNodes(m);
  const edges = collectEdges(m);
  const index = (pick: (e: RefEdge) => string, other: (e: RefEdge) => string): Map<string, string[]> => {
    const map = new Map<string, Set<string>>();
    for (const e of edges) (map.get(pick(e)) ?? map.set(pick(e), new Set()).get(pick(e))!).add(other(e));
    return new Map([...map].map(([k, v]) => [k, [...v].sort(cmp)]));
  };
  const users = index((e) => e.to, (e) => e.from);
  const used = index((e) => e.from, (e) => e.to);
  return { nodes, edges, usedBy: (id) => users.get(id) ?? [], uses: (id) => used.get(id) ?? [] };
}
