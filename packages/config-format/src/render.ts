import { renderYaml } from './canonical.ts';
import { buildRefGraph } from './refs.ts';
import { renderCsv } from './csv.ts';
import { CSV_MIN_COLUMNS, CSV_MIN_ROWS, caseCollisions, locateFile, pathFor } from './layout.ts';
import { FIELD_ORDER } from './model.ts';
import type { FileKind, PackageFiles, PackageModel, TableBundle } from './model.ts';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A copy of the items in code-point order of `by` (the input is not changed). */
function sorted<T>(items: readonly T[] | undefined, by: (item: T) => string): T[] {
  return [...(items ?? [])].sort((a, b) => cmp(by(a), by(b)));
}
const sortedStrings = (items: readonly string[] | undefined): string[] | undefined => (items === undefined ? undefined : [...items].sort(cmp));

export { CSV_MIN_COLUMNS, CSV_MIN_ROWS };

/** function key -> sorted places that call it (`transition:wf.t`, `workflow:wf`, `form:f`, `inflow:s`, `table:t`, `report:r`, `connector:c`), from the reference graph. */
export function functionUsers(m: PackageModel): Map<string, string[]> {
  const users = new Map<string, Set<string>>();
  for (const e of buildRefGraph(m).edges) {
    if (!e.to.startsWith('function:')) continue;
    const transition = /^transitions\/([^./[]+)/.exec(e.via);
    const place = e.from.startsWith('workflow:') && transition ? `transition:${e.from.slice('workflow:'.length)}.${transition[1]}` : e.from;
    const key = e.to.slice('function:'.length);
    users.set(key, (users.get(key) ?? new Set()).add(place));
  }
  return new Map([...users].map(([k, v]) => [k, [...v].sort(cmp)]));
}

function renderRows(files: PackageFiles, key: string, bundle: TableBundle): void {
  const rows = bundle.rows;
  if (!rows) return;
  if (bundle.table.data !== 'config') throw new TypeError(`tables/${key}: rows are only kept for tables marked data: config`);
  const rowKey = bundle.table.rowKey;
  if (rowKey === undefined) throw new TypeError(`tables/${key}: rows need the table's rowKey`);
  const ordered = sorted(rows.rows, (r) => String(r[rowKey] ?? ''));
  if (bundle.table.columns.length >= CSV_MIN_COLUMNS || ordered.length >= CSV_MIN_ROWS) put(files, 'rows-csv', [key], renderCsv(ordered, rowKey));
  else put(files, 'rows', [key], renderYaml({ rows: ordered }, FIELD_ORDER.rows));
}

function put(files: PackageFiles, kind: Parameters<typeof pathFor>[0], keys: string[], text: string): void {
  const path = pathFor(kind, ...keys);
  if (locateFile(path) === null) throw new TypeError(`${path}: not a valid file name (a key is letters, digits, - and _)`);
  files.set(path, text);
}

/** The canonical files of a package: fixed field order, lists sorted by key, LF line ends. Output is sorted by path. */
export function renderPackage(m: PackageModel): PackageFiles {
  const files: PackageFiles = new Map();
  const yaml = (kind: FileKind, key: string[], value: unknown): void => put(files, kind, key, renderYaml(value, FIELD_ORDER[kind]));
  const users = functionUsers(m);

  yaml('manifest', [], m.manifest);
  for (const [k, e] of Object.entries(m.environments)) {
    yaml('environment', [k], { ...e, secrets: sortedStrings(e.secrets), schedules: sortedStrings(e.schedules), allowedHosts: sortedStrings(e.allowedHosts), mocks: e.mocks && sorted(e.mocks, (x) => x.operation) });
  }
  yaml('settings', [], { ...m.settings, modules: sorted(m.settings.modules, (x) => x.key), defaultRoleKeys: sortedStrings(m.settings.defaultRoleKeys) });
  yaml('attributes', [], { attributes: sorted(m.attributes, (a) => a.key) });
  yaml('renames', [], { renames: m.renames });
  for (const [k, r] of Object.entries(m.roles)) yaml('role', [k], { ...r, permissions: sortedStrings(r.permissions), moduleAccess: r.moduleAccess && sorted(r.moduleAccess, (x) => x.module).map((x) => ({ ...x, actions: sortedStrings(x.actions) })) });

  for (const [k, b] of Object.entries(m.tables)) {
    const t = b.table;
    yaml('table', [k], {
      ...t,
      columns: sorted(t.columns, (c) => c.key),
      checks: t.checks && sorted(t.checks, (c) => c.key),
      settings: t.settings && { ...t.settings, relatedViews: t.settings.relatedViews && sorted(t.settings.relatedViews, (v) => v.key) },
    });
    yaml('table-access', [k], {
      grants: sorted(b.access.grants, (g) => g.role).map((g) => ({ ...g, actions: sortedStrings(g.actions) })),
      columns: sorted(b.access.columns, (c) => `${c.column}\u0000${c.role}`),
    });
    for (const [v, view] of Object.entries(b.views)) yaml('view', [k, v], { ...view, columns: sorted(view.columns, (c) => c.key) });
    renderRows(files, k, b);
  }

  for (const [k, b] of Object.entries(m.workflows)) {
    const w = b.workflow;
    yaml('workflow', [k], {
      ...w,
      states: sorted(w.states, (s) => s.key),
      timers: sorted(w.timers, (t) => `${t.stateKey}\u0000${t.key}`),
      emitters: [...w.emitters].sort((a, c) => a.position - c.position || cmp(JSON.stringify(a), JSON.stringify(c))),
      bindings: sorted(w.bindings, (x) => x.table),
      invokers: sorted(w.invokers, (x) => x.key),
      access: { ...w.access, grants: sorted(w.access.grants, (g) => g.role) },
      stateLocks: sorted(w.stateLocks, (l) => `${l.state}\u0000${l.column}`),
    });
    for (const [t, tr] of Object.entries(b.transitions)) yaml('transition', [k, t], { ...tr, allowedRoles: sortedStrings(tr.allowedRoles), escalationRoles: sortedStrings(tr.escalationRoles) });
    for (const [s, sample] of Object.entries(b.samples)) yaml('sample', [k, s], sample);
  }

  for (const [k, f] of Object.entries(m.forms)) yaml('form', [k], f);

  for (const [k, b] of Object.entries(m.functions)) {
    yaml('function', [k], { ...b.meta, usedBy: users.get(k) ?? [] });
    put(files, 'function-code', [k], b.code);
    yaml('function-tests', [k], { tests: sorted(b.tests.tests, (t) => t.name) });
  }
  for (const [k, b] of Object.entries(m.rules)) {
    yaml('rule', [k], b.rule);
    yaml('rule-tests', [k], { tests: sorted(b.tests.tests, (t) => t.name) });
  }
  for (const [k, r] of Object.entries(m.reports)) {
    yaml('report', [k], { ...r, access: r.access && { grants: sorted(r.access.grants, (g) => g.role).map((g) => ({ ...g, actions: sortedStrings(g.actions) })), overrides: sorted(r.access.overrides, (o) => `${o.measure}\u0000${o.role}`) } });
  }
  for (const [k, b] of Object.entries(m.connectors)) {
    yaml('connector', [k], b.connector);
    for (const [o, op] of Object.entries(b.operations)) yaml('operation', [k, o], op);
  }
  for (const [k, b] of Object.entries(m.inflows)) {
    yaml('inflow-connection', [k], b.connection);
    yaml('inflow-sync', [k], b.sync);
    yaml('inflow-mapping', [k], { mapping: sorted(b.mapping.mapping, (e) => `${e.column}\u0000${e.source}`) });
  }
  for (const [k, a] of Object.entries(m.accessTests)) yaml('access-test', [k], a);

  const collisions = caseCollisions(files.keys());
  if (collisions.length > 0) throw new TypeError(`keys that differ only in case cannot share a disk: ${collisions.map((g) => g.join(' / ')).join('; ')}`);
  return new Map([...files].sort(([a], [b]) => cmp(a, b)));
}
