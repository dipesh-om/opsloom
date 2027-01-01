import { isDeepStrictEqual } from 'node:util';
import { buildRefGraph, diffPackages, draftOnlyIds, objectId, RowKeyError, orderChanges, withoutDraftOnly, type Change, type OmittedRef, type PackageModel, type ReportFile } from '@wb/config-format';
import type { PermissionKey } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { REGISTRY } from './registry';
import { bindingPostsToLedger, workflowParts } from './appliers/workflow-parts';

const ARCHIVED_KEY = 'archived';

/**
 * `serverOnly` of a form field is derived (the server marks a computed field over a column hidden from a role that can open the form, on every publish; what a
 * file says never counts), and the export leaves it out. A file that carries it (written by hand or exported by an older server) is compared without it, so
 * the same package converges whatever the access of the workspace it came from.
 */
function withoutDerived(m: PackageModel): PackageModel {
  const hasFlag = Object.values(m.forms).some((f) => JSON.stringify(f.sections).includes('"serverOnly"'));
  if (!hasFlag) return m;
  const strip = (v: unknown): unknown => (Array.isArray(v) ? v.map(strip) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== 'serverOnly').map(([k, x]) => [k, strip(x)])) : v);
  return { ...m, forms: Object.fromEntries(Object.entries(m.forms).map(([k, f]) => [k, { ...f, sections: strip(f.sections) as typeof f.sections }])) };
}

/**
 * A row of a rows file that says `archived: true` is a row the package wants gone: it is compared as absent, so the plan holds its removal (an archive) while
 * the row is live and nothing once it is archived (an export lists only live rows, so the same package converges). Not when the table has a column of that key.
 */
export function withoutArchivedRows(m: PackageModel): PackageModel {
  const marked = (key: string, r: Record<string, unknown>): boolean => r[ARCHIVED_KEY] === true && !m.tables[key]!.table.columns.some((c) => c.key === ARCHIVED_KEY);
  if (!Object.entries(m.tables).some(([k, b]) => b.rows?.rows.some((r) => marked(k, r)))) return m;
  return { ...m, tables: Object.fromEntries(Object.entries(m.tables).map(([k, b]) => [k, b.rows ? { ...b, rows: { ...b.rows, rows: b.rows.rows.filter((r) => !marked(k, r)) } } : b])) };
}

/**
 * A file with `status: draft-only` is a stub of an object that has no published version (spec section 3): it says "leave this object alone". It is compared as
 * absent on BOTH sides, so it adds nothing, changes nothing and removes nothing, whatever the workspace holds under its key. What the workspace holds only as a
 * draft stays in `omitted`, so a published file over it is still blocked. A published object that refers to a stub the workspace has no published version of
 * cannot be applied (its reference would point at nothing published): refused when the plan adds or changes it (`refuseUnpublishedReferences`, after the diff).
 * A referrer the plan leaves alone (a table bound to a workflow that is only a draft, say) is not a problem: it already is what the workspace holds.
 */
function withoutDraftOnlyFiles(current: PackageModel, desired: PackageModel): { current: PackageModel; desired: PackageModel; dangling: { from: string; to: string }[] } {
  const stubs = draftOnlyIds(desired);
  if (stubs.size === 0) return { current, desired, dangling: [] };
  const graph = buildRefGraph(desired);
  const held = (id: string): boolean => {
    const [kind, ...rest] = id.split(':');
    const key = rest.join(':');
    return key in ({ workflow: current.workflows, form: current.forms, function: current.functions, rule: current.rules } as Record<string, Record<string, unknown>>)[kind!]!;
  };
  const dangling = [...stubs].filter((id) => !held(id)).flatMap((id) => graph.usedBy(id).filter((from) => !stubs.has(from)).map((from) => ({ from, to: id })));
  return { current: withoutDraftOnly(current, stubs), desired: withoutDraftOnly(desired), dangling };
}

/**
 * A rule file may leave `effectiveFrom` out. A rule the workspace holds with the same content keeps the date it has (the export always writes one, so without this
 * the file would plan a change on every apply); a new rule, or a changed one, takes today's date of the workspace when it is published (the rule applier).
 */
export function keepRuleDates(current: PackageModel, desired: PackageModel): PackageModel {
  const same = isDeepStrictEqual;
  let out: PackageModel | null = null;
  for (const [key, d] of Object.entries(desired.rules)) {
    const have = current.rules[key];
    if (d.rule.effectiveFrom || !have?.rule.effectiveFrom) continue;
    const { effectiveFrom: _was, ...rest } = have.rule;
    const { effectiveFrom: _none, ...file } = d.rule; // a null date in the file counts as none
    if (!same(rest, file) || !same(have.tests, d.tests)) continue;
    out ??= { ...desired, rules: { ...desired.rules } };
    out.rules[key] = { ...d, rule: { ...d.rule, effectiveFrom: have.rule.effectiveFrom } };
  }
  return out ?? desired;
}

/**
 * `desired` once the plan is made: a stub stands for what the workspace holds under its key (the published object, which the plan leaves as it is), or for
 * nothing. The appliers and the checks read `desired` for the objects they act on, and must never take a stub's empty body for them.
 */
export function settleDraftOnly(current: PackageModel, desired: PackageModel): PackageModel {
  const stubs = draftOnlyIds(desired);
  if (stubs.size === 0) return desired;
  const out = withoutDraftOnly(desired);
  const held = { workflow: [current.workflows, out.workflows], form: [current.forms, out.forms], function: [current.functions, out.functions], rule: [current.rules, out.rules] } as unknown as Record<string, [Record<string, unknown>, Record<string, unknown>]>;
  for (const id of stubs) {
    const kind = id.slice(0, id.indexOf(':'));
    const key = id.slice(id.indexOf(':') + 1);
    const [have, into] = held[kind]!;
    if (key in have) into[key] = have[key];
  }
  return out;
}

/**
 * A calculated column is made after the plain columns of the apply (all tables), and after the calculated columns it reads: the formula is checked when the column
 * is added, so a sibling that does not exist yet is `unknown_column`. The package orders columns by id, which puts `deployable` before `total_cars`. Only the
 * order of the column changes among themselves moves (they keep their rank slot); an input from another table is not followed, as such a column is made in id order.
 */
export function calcColumnsLast(changes: Change[], desired: PackageModel): Change[] {
  const calcOf = (c: Change) => {
    if (c.kind !== 'column' || c.op === 'remove') return undefined;
    const [t, k] = c.key.split('.') as [string, string];
    return desired.tables[t]?.table.columns.find((x) => x.key === k)?.calc;
  };
  const slots = changes.flatMap((c, i) => (c.kind === 'column' && c.op !== 'remove' ? [i] : []));
  const cols = slots.map((i) => changes[i]!);
  const plain = cols.filter((c) => calcOf(c) === undefined);
  const calcs = cols.filter((c) => calcOf(c) !== undefined);
  if (calcs.length === 0) return changes;
  // among the calculated columns: one that reads another (same table) follows it
  const reads = (c: Change): Set<string> => {
    const t = c.key.split('.')[0]!;
    const calc = calcOf(c) as { inputs?: Record<string, { column?: unknown; link?: unknown }>; asOf?: { column?: unknown } };
    const own = Object.values(calc.inputs ?? {}).flatMap((src) => (typeof src?.column === 'string' && typeof src.link !== 'string' ? [src.column] : []));
    if (typeof calc.asOf?.column === 'string') own.push(calc.asOf.column);
    return new Set(own.map((k) => `${t}.${k}`));
  };
  const ordered: Change[] = [];
  const pending = [...calcs];
  while (pending.length > 0) {
    const i = pending.findIndex((c) => ![...reads(c)].some((k) => pending.some((o) => o !== c && o.key === k)));
    ordered.push(...pending.splice(i === -1 ? 0 : i, 1));
  }
  const next = [...plain, ...ordered];
  const out = [...changes];
  slots.forEach((slot, n) => (out[slot] = next[n]!));
  return out;
}

/**
 * A workflow is published after the workflows whose steps it fires. The publish checks each `fire_transition` against the workflows already published
 * (`effect_transition`), and the changes come in key order, so `drawdown` could not fire a step of `emi` on a fresh deploy. Only the order of the workflow
 * changes among themselves moves (they keep their rank slots); a fire into a workflow this apply does not publish, or inside a cycle, leaves the key order as it is.
 */
export function firedWorkflowsFirst(changes: Change[], desired: PackageModel): Change[] {
  const slots = changes.flatMap((c, i) => (c.kind === 'workflow' && c.op !== 'remove' && desired.workflows[c.key] !== undefined ? [i] : []));
  if (slots.length < 2) return changes;
  const mine = slots.map((i) => changes[i]!);
  const fires = (node: unknown, out: { table: string; transitionKey: string }[]): void => {
    if (Array.isArray(node)) return node.forEach((x) => fires(x, out));
    if (node === null || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (o.kind === 'fire_transition' && typeof o.table === 'string' && typeof o.transitionKey === 'string') out.push({ table: o.table, transitionKey: o.transitionKey });
    for (const v of Object.values(o)) fires(v, out);
  };
  const defines = (key: string, table: string, transitionKey: string): boolean => {
    const b = desired.workflows[key];
    return b !== undefined && (b.workflow.bindings ?? []).some((x) => x.table === table) && Object.values(b.transitions).some((t) => t.key === transitionKey);
  };
  const after = (c: Change): Set<string> => {
    const found: { table: string; transitionKey: string }[] = [];
    fires(desired.workflows[c.key], found);
    return new Set(mine.filter((o) => o !== c && found.some((f) => defines(o.key, f.table, f.transitionKey))).map((o) => o.key));
  };
  const needs = new Map(mine.map((c) => [c.key, after(c)]));
  const ordered: Change[] = [];
  const pending = [...mine];
  while (pending.length > 0) {
    // the first (in key order) whose fired workflows are all placed; in a cycle, the first left
    const i = pending.findIndex((c) => ![...needs.get(c.key)!].some((k) => pending.some((o) => o.key === k)));
    ordered.push(...pending.splice(i === -1 ? 0 : i, 1));
  }
  const out = [...changes];
  slots.forEach((slot, n) => (out[slot] = ordered[n]!));
  return out;
}

/** The differences between two states as ordered changes. Modules live in `workspace/settings.yaml`, so the diff holds no module change: they are made here, by key. */
export function planChanges(current: PackageModel, desired: PackageModel, appliedRenames: Set<string>, omitted: readonly OmittedRef[]): Change[] {
  let dangling: { from: string; to: string }[];
  ({ current, desired, dangling } = withoutDraftOnlyFiles(current, desired));
  desired = withoutArchivedRows(desired);
  let changes: Change[];
  try {
    changes = diffPackages(withoutDerived(current), withoutDerived(desired), { appliedRenames, omitted });
  } catch (e) {
    // a rows file that cannot be keyed: the code and the table, never a value
    if (e instanceof RowKeyError) throw new PlatformError('invalid_definition', 'The rows of this package cannot be applied', { reason: e.code, table: e.table });
    throw e;
  }
  const cur = new Map(current.settings.modules.map((m) => [m.key, m]));
  const des = new Map(desired.settings.modules.map((m) => [m.key, m]));
  const mod = (op: Change['op'], key: string): Change => ({ op, id: objectId('module', key), kind: 'module', key });
  for (const [key, m] of des) {
    const before = cur.get(key);
    if (!before) changes.push(mod('add', key));
    else if (!isDeepStrictEqual(before, m)) changes.push(mod('change', key));
  }
  for (const key of cur.keys()) if (!des.has(key)) changes.push(mod('remove', key));
  // a column, view, rows or access change is a change of its table: the references of a table are read from its columns and checks
  const touched = new Set(changes.filter((c) => c.op !== 'remove').flatMap((c) => (['column', 'view', 'rows', 'tableAccess'].includes(c.kind) ? [c.id, objectId('table', c.key.split('.')[0]!)] : [c.id])));
  const refused = dangling.filter((d) => touched.has(d.from));
  if (refused.length > 0) {
    throw new PlatformError('invalid_definition', 'An object of this package refers to one that has no published version', { reason: 'unpublished_reference', references: refused });
  }
  return firedWorkflowsFirst(calcColumnsLast(orderChanges(changes), desired), desired);
}

/**
 * The changes of an apply: the plan plus a republish of every workflow that refers to a function, form or rule this apply adds or changes (spec 4.3: every
 * reference is pinned to the version the same deploy publishes). Such a workflow has no change of its own in the package, so it is added as a `change` with
 * no fields: it gets a new version from its files, pinned to the new versions. A workflow that refers to nothing published here is left alone (applying the
 * same package twice writes no version). Dependents are read from the references of the package, which for an unchanged workflow are the published ones.
 */
export function planApplyChanges(current: PackageModel, desired: PackageModel, appliedRenames: Set<string>, omitted: readonly OmittedRef[]): Change[] {
  const changes = accessFirst(planChanges(current, desired, appliedRenames, omitted));
  const published = changes.filter((c) => (c.kind === 'function' || c.kind === 'form' || c.kind === 'rule') && c.op !== 'remove');
  if (published.length === 0) return changes;
  const graph = buildRefGraph(desired);
  const have = new Set(changes.filter((c) => c.kind === 'workflow').map((c) => c.key));
  const extra = new Map<string, Change>();
  for (const c of published) {
    for (const from of graph.usedBy(c.id)) {
      if (!from.startsWith('workflow:')) continue;
      const key = from.slice('workflow:'.length);
      if (have.has(key) || extra.has(key) || !desired.workflows[key] || !current.workflows[key]) continue;
      // no `fields`: a change of the package's own files always names its fields, this one has none
      extra.set(key, { op: 'change', id: objectId('workflow', key), kind: 'workflow', key });
    }
  }
  return extra.size === 0 ? changes : accessFirst(firedWorkflowsFirst(calcColumnsLast(orderChanges([...changes, ...extra.values()]), desired), desired));
}

/**
 * Table access (grants and column levels) is applied before the functions, rules, forms and workflows: a form publishes with `serverOnly` computed from the
 * column levels of the moment, and a workflow's read-as check reads the grants, so both must see the access of the same package, not the old one.
 */
function accessFirst(changes: Change[]): Change[] {
  const live = changes.filter((c) => c.op !== 'remove');
  const access = live.filter((c) => c.kind === 'tableAccess');
  if (access.length === 0) return changes;
  const rest = live.filter((c) => c.kind !== 'tableAccess');
  const at = rest.findIndex((c) => c.kind === 'function' || c.kind === 'rule' || c.kind === 'form' || c.kind === 'workflow' || c.kind === 'state' || c.kind === 'transition' || c.kind === 'report');
  const head = at < 0 ? rest : rest.slice(0, at);
  const tail = at < 0 ? [] : rest.slice(at);
  return [...head, ...access, ...tail, ...changes.filter((c) => c.op === 'remove')];
}

/**
 * The column changes that decide who sees a column's values: a mask or a computed-value override (set, changed or dropped, on an existing
 * column or a new one). They widen what readers of the table see, so they count as granting.
 */
export function accessColumnChanges(changes: Change[], desired: PackageModel): Change[] {
  const wide = (path: string): boolean => path === 'mask' || path.startsWith('mask.') || path === 'calcHiddenOverride';
  return changes.filter((c) => {
    if (c.kind !== 'column' || c.op === 'remove') return false;
    if ((c.fields ?? []).some((f) => wide(f.path))) return true;
    if (c.op !== 'add') return false;
    const col = desired.tables[c.key.slice(0, c.key.indexOf('.'))]?.table.columns.find((x) => x.key === c.key.slice(c.key.indexOf('.') + 1));
    return col !== undefined && (col.mask !== undefined || col.calcHiddenOverride !== undefined);
  });
}

const accessOf = (r: ReportFile | undefined): { grants: unknown[]; overrides: unknown[] } => ({ grants: r?.access?.grants ?? [], overrides: r?.access?.overrides ?? [] });
const hasAccess = (r: ReportFile | undefined): boolean => accessOf(r).grants.length > 0 || accessOf(r).overrides.length > 0;

/** A report change that sets who reads the report, or the floor of a small group (an add that carries access, or a change of it): granting. */
export function reportAccessChanges(changes: Change[], current: PackageModel, desired: PackageModel): Change[] {
  return changes.filter((c) => {
    if (c.kind !== 'report' || c.op === 'remove' || c.op === 'rename') return false;
    const d = desired.reports[c.key];
    return c.op === 'add' ? hasAccess(d) : !isDeepStrictEqual(accessOf(current.reports[c.key]), accessOf(d));
  });
}

type Effects = readonly { kind?: unknown }[] | undefined;
const postsToLedger = (effects: Effects): boolean => (effects ?? []).some((e) => e.kind === 'ledger_post');

/** What a workflow of the package does that only a person decides: a transition that reads as the workflow (it sees what the actor does not), and a ledger post. */
function workflowFacts(desired: PackageModel, key: string): { readAs: boolean; ledger: boolean } {
  const b = desired.workflows[key];
  if (!b) return { readAs: false, ledger: false };
  const ts = Object.values(b.transitions);
  return {
    readAs: ts.some((t) => t.readAs === 'workflow'),
    ledger: ts.some((t) => postsToLedger(t.commitEffects as Effects)) || postsToLedger(b.workflow.version.startEffects as Effects) || (b.workflow.bindings ?? []).some((x) => bindingPostsToLedger(x)),
  };
}

/**
 * A connector or inflow change that carries a credential: it adds a secret link, changes which secret is linked, or changes what the stored secret is
 * bound to (a connector's origin or auth scheme; a connection's config or connector), which clears it. An API key never makes one.
 */
function credentialChange(c: Change, current: PackageModel, desired: PackageModel): boolean {
  if (c.op === 'remove' || c.op === 'rename') return false;
  const paths = (c.fields ?? []).map((f) => f.path);
  if (c.kind === 'connector') {
    const d = desired.connectors[c.key]?.connector.secret;
    const cur = current.connectors[c.key]?.connector.secret;
    if (c.op === 'add') return d !== undefined;
    return !isDeepStrictEqual(cur, d) || (cur !== undefined && paths.some((p) => /^(baseUrl|authType|authConfig)(\.|$)/.test(p)));
  }
  const d = desired.inflows[c.key]?.connection.secret;
  const cur = current.inflows[c.key]?.connection.secret;
  if (c.op === 'add') return d !== undefined;
  // stricter than the apply's own re-link rule (`bindingChanged`: an origin or connector change): a key may not touch ANY field of a connection that holds a secret
  // (the name included), so it never decides what a credential-bearing connection is called or configured as
  return !isDeepStrictEqual(cur, d) || (cur !== undefined && paths.some((p) => p.startsWith('connection')));
}

/**
 * A table change that sets or changes the data role or the row key (an add that is config data counts). It decides which rows an export writes to a file,
 * so it is the table designer's to make (`manage_tables`) and never an API key's.
 */
export function dataRoleChange(c: Change, current: PackageModel, desired: PackageModel, changes: readonly Change[] = []): boolean {
  if (c.kind !== 'table' || c.op === 'remove' || c.op === 'rename') return false;
  const d = desired.tables[c.key]?.table;
  const cur = current.tables[c.key]?.table;
  if (!d) return false;
  if (c.op === 'add') return d.data === 'config';
  if (d.data !== (cur?.data ?? 'operational')) return true;
  if ((d.rowKey ?? null) === (cur?.rowKey ?? null)) return false;
  // the row key column renamed (same column, new key) is not a new choice of key
  const renamed = changes.some((x) => x.kind === 'column' && x.op === 'rename' && x.key === `${c.key}.${d.rowKey}` && x.fromKey !== undefined && (x.fromKey === cur?.rowKey || x.fromKey === `${c.key}.${cur?.rowKey}`));
  return !renamed;
}

/** The ids of the changes that grant: what an API key never applies (a human decides it, under rule 7). */
function grantingChanges(changes: Change[], current: PackageModel, desired: PackageModel): string[] {
  const access = new Set(accessColumnChanges(changes, desired).map((c) => c.id));
  const reportAccess = new Set(reportAccessChanges(changes, current, desired).map((c) => c.id));
  const formTables = new Set(Object.values(current.forms).map((f) => f.table).filter((t): t is string => !!t));
  return changes
    .filter((c) => {
      if (c.kind === 'role' || c.kind === 'tableAccess') return true;
      if (dataRoleChange(c, current, desired, changes)) return true;
      if (c.kind === 'module') return c.op === 'add';
      if (c.kind === 'settings') return (c.fields ?? []).some((f) => f.path.startsWith('defaultRoleKeys') || f.path.startsWith('mfaRequiredRoles'));
      if (c.kind === 'column' && access.has(c.id)) return true;
      if ((c.kind === 'connector' || c.kind === 'inflow') && credentialChange(c, current, desired)) return true;
      if (c.kind === 'report' && reportAccess.has(c.id)) return true;
      if (c.kind === 'workflow' && c.op !== 'remove') {
        const f = workflowFacts(desired, c.key);
        // role grants and state locks decide who sees and does what in a workflow: granting. A table binding is not (the human decided that a key may
        // apply one: it acts as its creator, who needs manage_tables and the rest as for a person; the apply warns that it auto-starts runs).
        const p = workflowParts(current, desired, c.key);
        return f.readAs || f.ledger || p.grants.length > 0 || p.locks.length > 0 || p.hub.length > 0 || p.removed.grants || p.removed.locks;
      }
      if (c.kind === 'column' && c.op === 'rename') return formTables.has(c.key.slice(0, c.key.indexOf('.')));
      return false;
    })
    .map((c) => c.id)
    .sort();
}

/**
 * The permissions a person needs for these changes, on top of `manage_workspace`: the ones the routes of the same objects ask for (forms
 * `manage_forms`, functions `manage_functions`, rules `manage_rules`; the approver holds `publish_rules`, reports `manage_reports` and `manage_access` for access,
 * workflows `design_workflows` and `publish_workflows`, `manage_tables` for a binding, `manage_access` for role grants and state locks, and `ledger_post` for one that posts to the ledger). An API key is not asked.
 */
export function requiredPermissions(changes: Change[], current: PackageModel, desired: PackageModel): PermissionKey[] {
  const need = new Set<PermissionKey>();
  for (const c of changes) {
    if (dataRoleChange(c, current, desired, changes)) need.add('manage_tables');
    if (c.kind === 'form') need.add('manage_forms');
    else if (c.kind === 'function') need.add('manage_functions');
    else if (c.kind === 'rule') need.add('manage_rules'); // publishing is the approver's right (`publish_rules`), checked on them
    else if (c.kind === 'report') need.add('manage_reports');
    else if (c.kind === 'connector' || c.kind === 'operation') need.add('manage_integrations');
    else if (c.kind === 'inflow') need.add('manage_inflow');
    else if (c.kind === 'workflow' && c.op !== 'remove') {
      need.add('design_workflows');
      need.add('publish_workflows');
      if (workflowFacts(desired, c.key).ledger) need.add('ledger_post');
      const p = workflowParts(current, desired, c.key);
      // a binding that stays but whose start checks call a function this apply publishes is pinned again: the update of a binding asks the same right
      const calls = (desired.workflows[c.key]?.workflow.bindings?.[0]?.startChecks ?? []).flatMap((x) => (x.function ? [x.function.functionId] : []));
      const published = calls.some((f) => changes.some((x) => x.kind === 'function' && x.op !== 'remove' && x.key === f));
      if (p.binding || published) need.add('manage_tables');
      if (p.grants.length > 0 || p.locks.length > 0 || p.hub.length > 0 || p.removed.grants || p.removed.locks) need.add('manage_access');
    }
  }
  if (reportAccessChanges(changes, current, desired).length > 0) need.add('manage_access');
  return [...need].sort();
}

/**
 * Refuses what the engine cannot apply, before anything is written (and again inside the transaction). Names kinds, ids and codes only.
 * `key`: the apply is made by an API key (acting as its creator), which may not make a change that grants.
 */
export function assertApplicable(changes: Change[], current: PackageModel, desired: PackageModel, opts: { key: boolean }): void {
  const blocked = changes.filter((c) => c.blocked);
  if (blocked.length > 0) {
    const reasons = [...new Set(blocked.map((c) => c.blocked!.reason))].sort();
    throw new PlatformError('conflict', 'The server holds an object this change collides with that the package cannot describe', {
      reason: reasons[0],
      objects: blocked.map((c) => c.id).sort(),
    });
  }
  // A function, form or rule that a workflow (or form) of the package still uses cannot go: refused here, before anything is written.
  const removals = changes.filter((c) => c.op === 'remove' && (c.kind === 'function' || c.kind === 'form' || c.kind === 'rule'));
  const graph = removals.length > 0 ? buildRefGraph(desired) : null;
  const inUse = removals.filter((c) => graph!.usedBy(c.id).length > 0).map((c) => c.id).sort();
  if (inUse.length > 0) throw new PlatformError('invalid_definition', 'An object that is still used cannot be removed', { reason: 'object_in_use', objects: inUse });
  const kinds = REGISTRY.refusal(changes);
  if (kinds.length > 0) throw new PlatformError('invalid_definition', 'This package changes kinds of objects the apply does not take yet', { reason: 'unsupported_kind', kinds });
  const refused: { id: string; reason: string }[] = [];
  for (const c of changes) {
    const reason = REGISTRY.get(c.kind)?.unsupported?.(c, { current, desired });
    if (reason) refused.push({ id: c.id, reason });
  }
  if (refused.length > 0) throw new PlatformError('invalid_definition', 'Some changes of this package cannot be applied', { reason: 'unsupported_change', changes: refused });

  // A table that is archived keeps its key: a package that removes one and adds it again under the same key cannot be applied.
  const gone = new Set(changes.filter((c) => c.kind === 'table' && (c.op === 'remove' || c.op === 'rename')).map((c) => (c.op === 'rename' ? c.fromKey! : c.key)));
  const again = changes.filter((c) => c.kind === 'table' && c.op === 'add' && gone.has(c.key)).map((c) => c.id).sort();
  if (again.length > 0) throw new PlatformError('invalid_definition', 'A table cannot be removed and added again under the same key in one package', { reason: 'table_removed_and_readded', objects: again });

  // A module goes only when it holds no table: the tables of the workspace (archived ones stay in their module) must move out first.
  const occupied = new Set(Object.values(current.tables).map((t) => t.table.module));
  const full = changes.filter((c) => c.kind === 'module' && c.op === 'remove' && occupied.has(c.key)).map((c) => c.id).sort();
  if (full.length > 0) throw new PlatformError('invalid_definition', 'A module that still holds tables cannot be removed', { reason: 'module_not_empty', objects: full });

  if (opts.key) {
    const grants = grantingChanges(changes, current, desired);
    if (grants.length > 0) throw new PlatformError('forbidden', 'An API key cannot apply a change that grants', { reason: 'principal_cannot_grant', changes: grants });
  }
}

/** The ids of the objects of the kinds this engine applies that a state holds: what a deployment keeps a hash of. */
export function appliedIds(model: PackageModel): string[] {
  const ids: string[] = ['settings:settings'];
  for (const m of model.settings.modules) ids.push(objectId('module', m.key));
  for (const a of model.attributes) ids.push(objectId('attribute', a.key));
  for (const k of Object.keys(model.roles)) ids.push(objectId('role', k));
  for (const [t, b] of Object.entries(model.tables)) {
    ids.push(objectId('table', t), objectId('tableAccess', t));
    for (const c of b.table.columns) ids.push(objectId('column', `${t}.${c.key}`));
    for (const v of Object.keys(b.views)) ids.push(objectId('view', `${t}.${v}`));
    if (b.rows) ids.push(objectId('rows', t));
  }
  for (const k of Object.keys(model.accessTests)) ids.push(objectId('accessTest', k));
  for (const k of Object.keys(model.forms)) ids.push(objectId('form', k));
  for (const k of Object.keys(model.functions)) ids.push(objectId('function', k));
  for (const k of Object.keys(model.rules)) ids.push(objectId('rule', k));
  for (const k of Object.keys(model.reports)) ids.push(objectId('report', k));
  for (const k of Object.keys(model.workflows)) ids.push(objectId('workflow', k));
  for (const k of Object.keys(model.connectors)) ids.push(objectId('connector', k));
  for (const k of Object.keys(model.inflows)) ids.push(objectId('inflow', k));
  return ids;
}
