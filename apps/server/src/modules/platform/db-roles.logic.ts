import type { DbRoleGrantRowDTO, DbRoleProblem, DbRoleStatus } from '@wb/types';

/**
 * Per-workspace database roles (Track X2, D7). Pure logic: the catalog facts of one workspace's role, the health verdict
 * computed from them, and the statements that repair it. No I/O; `db-roles.service.ts` reads the facts and runs the
 * statements through DdlPool as wb_ddl.
 *
 * The role `wb_ws_<workspace id hex>` is NOLOGIN and holds exactly this, and nothing anywhere else:
 *   - the schema `data_<key>`: wb_app's own privileges on it (USAGE),
 *   - every table, view, materialized view and sequence of that schema: wb_app's direct privileges on the same object
 *     (select/insert/update on a table, usage on a sequence, select on a report view, nothing on its materialized view),
 *   - default privileges of wb_ddl in that schema for tables (select, insert, update) and sequences (usage), so a table
 *     created later is covered at once.
 * Every identifier below comes from `roleName(ws)` or from the catalog rows of that workspace, never from a request.
 */

const ROLE_RE = /^wb_ws_[0-9a-f]{32}$/;
const SCHEMA_RE = /^data_[a-z][a-z0-9_]{0,62}$/;
/** The only privilege names a statement may carry (they come from `aclexplode`, but the list is closed anyway). */
const PRIVILEGES = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'USAGE', 'CREATE', 'EXECUTE', 'MAINTAIN']);

/** `wb_ws_` + the workspace id as 32 lower-case hex digits (the same as `private.db_role_name`). */
export function roleName(ws: string): string {
  const hex = ws.replaceAll('-', '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error('db role: workspace id is not a uuid');
  return `wb_ws_${hex}`;
}

/** The workspace uuid inside a role name `wb_ws_<32 hex>` (the role DDL functions take the uuid, never a name). */
function uuidOfRole(role: string): string {
  if (!ROLE_RE.test(role)) throw new Error('db role: bad role name');
  const h = role.slice('wb_ws_'.length);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The fixed allowlist of what the role may ever hold, per object kind; the expected set is wb_app's privileges cut to it. */
const ALLOWED: Readonly<Record<RelationKind | 'schema', readonly string[]>> = {
  schema: ['USAGE'],
  table: ['INSERT', 'SELECT', 'UPDATE'],
  view: ['SELECT'],
  matview: [],
  sequence: ['USAGE'],
};
export const allowedPrivs = (kind: RelationKind | 'schema', p: string[]): string[] => p.filter((x) => ALLOWED[kind].includes(x));

/** Quotes one identifier read from the catalog (doubles embedded quotes). */
const qi = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export type RelationKind = 'table' | 'view' | 'matview' | 'sequence';
const KIND_OF: Readonly<Record<string, RelationKind>> = { r: 'table', p: 'table', f: 'table', v: 'view', m: 'matview', S: 'sequence' };
export const relationKind = (relkind: string): RelationKind => KIND_OF[relkind] ?? 'table';

export interface RelationFact {
  name: string;
  kind: RelationKind;
  owner: string;
  /** Direct privileges the role holds on it. */
  actual: string[];
  /** wb_app's direct privileges on it: what the role is expected to hold. */
  expected: string[];
}

type ForeignClass = 'relation' | 'schema' | 'function' | 'column' | 'default';
/** A grant to the role outside the expected set: another schema's object, a function, a column, a default privilege. */
export interface ForeignFact {
  cls: ForeignClass;
  /** Schema name (null for a default privilege that is not schema-bound). */
  ns: string | null;
  name: string | null;
  /** relkind for a relation or column, the column name for a column, the object type letter for a default privilege. */
  sub: string | null;
  /** Identity arguments of a function. */
  args: string | null;
  owner: string;
  privs: string[];
}

export interface RoleFacts {
  schemaName: string;
  roleName: string;
  role: { exists: boolean; flags: string[] };
  schema: { exists: boolean; owner: string | null; actual: string[]; expected: string[] };
  relations: RelationFact[];
  foreign: ForeignFact[];
}

export interface Verdict {
  status: DbRoleStatus;
  problems: DbRoleProblem[];
  grants: DbRoleGrantRowDTO[];
  tableCount: number;
}

const list = (p: string[]): string => (p.length === 0 ? 'none' : [...p].sort().join(', ').toLowerCase());
const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/** The default privileges wb_ddl keeps in the workspace schema for the role: tables select/insert/update, sequences usage. */
const EXPECTED_DEFAULTS: Readonly<Record<string, string[]>> = { r: ['INSERT', 'SELECT', 'UPDATE'], S: ['USAGE'] };
const DEFAULT_OBJECT: Readonly<Record<string, string>> = { r: 'tables', S: 'sequences', f: 'functions', T: 'types', n: 'schemas' };

const foreignLabel = (f: ForeignFact): string => {
  switch (f.cls) {
    case 'schema': return `schema ${f.ns}`;
    case 'function': return `function ${f.ns}.${f.name}(${f.args ?? ''})`;
    case 'column': return `column ${f.ns}.${f.name}.${f.sub}`;
    case 'default': return `default privileges of ${f.owner}${f.ns ? ` in ${f.ns}` : ''} on ${DEFAULT_OBJECT[f.sub ?? ''] ?? f.sub}`;
    default: return `${relationKind(f.sub ?? 'r')} ${f.ns}.${f.name}`;
  }
};

/** Is this default-privilege row the expected one (wb_ddl, this schema, tables or sequences, exactly the expected privileges)? */
const isExpectedDefault = (f: ForeignFact, schema: string): boolean =>
  f.owner === 'wb_ddl' && f.ns === schema && f.sub !== null && f.sub in EXPECTED_DEFAULTS && sameSet(f.privs, EXPECTED_DEFAULTS[f.sub]);

/** The health verdict of one workspace from its catalog facts. A workspace with neither schema nor role has nothing to grant: healthy. */
export function evaluate(f: RoleFacts): Verdict {
  const problems: DbRoleProblem[] = [];
  const grants: DbRoleGrantRowDTO[] = [];
  const tableCount = f.relations.filter((r) => r.kind === 'table').length;
  if (!f.schema.exists && !f.role.exists) return { status: 'healthy', problems, grants, tableCount: 0 };
  if (!f.role.exists) {
    problems.push({ kind: 'role_missing', object: f.roleName, expected: 'role exists (nologin)', actual: 'missing' });
    return { status: 'missing_role', problems, grants, tableCount };
  }
  if (f.role.flags.length > 0) {
    problems.push({ kind: 'stray_grant', object: `role ${f.roleName}`, expected: 'nologin, no role attributes', actual: f.role.flags.join(', ') });
  }
  // a workspace without tables has no schema yet (it is created with the first table): nothing to grant, nothing to check
  if (f.schema.exists) {
    if (f.schema.owner !== 'wb_ddl') {
      problems.push({ kind: 'schema_owner', object: f.schemaName, expected: 'owned by wb_ddl', actual: `owned by ${f.schema.owner}` });
    }
    const miss = f.schema.expected.filter((p) => !f.schema.actual.includes(p));
    const extra = f.schema.actual.filter((p) => !f.schema.expected.includes(p));
    if (miss.length > 0) problems.push({ kind: 'table_not_granted', object: `schema ${f.schemaName}`, expected: list(f.schema.expected), actual: list(f.schema.actual) });
    if (extra.length > 0) problems.push({ kind: 'stray_grant', object: `schema ${f.schemaName}`, expected: list(f.schema.expected), actual: list(f.schema.actual) });
  }
  for (const r of f.relations) {
    const miss = r.expected.filter((p) => !r.actual.includes(p));
    const extra = r.actual.filter((p) => !r.expected.includes(p));
    if (miss.length > 0) problems.push({ kind: 'table_not_granted', object: `${r.kind} ${f.schemaName}.${r.name}`, expected: list(r.expected), actual: list(r.actual) });
    if (extra.length > 0) problems.push({ kind: 'stray_grant', object: `${r.kind} ${f.schemaName}.${r.name}`, expected: list(r.expected), actual: list(r.actual) });
    if (r.kind !== 'sequence') grants.push({ table: r.name, tableId: null, expected: [...r.expected].sort().map((x) => x.toLowerCase()), actual: [...r.actual].sort().map((x) => x.toLowerCase()), ok: miss.length === 0 && extra.length === 0 });
  }
  for (const x of f.foreign) {
    if (x.cls === 'default') {
      if (isExpectedDefault(x, f.schemaName)) continue;
      problems.push({ kind: 'default_privileges', object: foreignLabel(x), expected: x.owner === 'wb_ddl' && x.ns === f.schemaName && x.sub && x.sub in EXPECTED_DEFAULTS ? list(EXPECTED_DEFAULTS[x.sub]) : 'none', actual: list(x.privs) });
    } else {
      problems.push({ kind: 'foreign_grant', object: foreignLabel(x), expected: 'none', actual: list(x.privs) });
    }
  }
  // the expected defaults must exist: one row for tables and one for sequences
  for (const sub of f.schema.exists ? Object.keys(EXPECTED_DEFAULTS) : []) {
    if (!f.foreign.some((x) => x.cls === 'default' && isExpectedDefault(x, f.schemaName) && x.sub === sub)) {
      const present = f.foreign.find((x) => x.cls === 'default' && x.owner === 'wb_ddl' && x.ns === f.schemaName && x.sub === sub);
      if (!present) problems.push({ kind: 'default_privileges', object: `default privileges of wb_ddl in ${f.schemaName} on ${DEFAULT_OBJECT[sub]}`, expected: list(EXPECTED_DEFAULTS[sub]), actual: 'none' });
    }
  }
  return { status: problems.length === 0 ? 'healthy' : 'drifted', problems, grants, tableCount };
}

const privList = (p: string[]): string => {
  const out = [...p].filter((x) => PRIVILEGES.has(x));
  if (out.length !== p.length || out.length === 0) throw new Error('db role: unexpected privilege name');
  return out.join(', ');
};
const relKeyword = (k: RelationKind): string => (k === 'sequence' ? 'sequence' : 'table');

/** One repair statement with the short label the audit row and the action result carry. */
interface RepairStep {
  label: string;
  sql: string;
}

export interface RepairPlan {
  steps: RepairStep[];
  /** Problems this plan cannot repair as wb_ddl (an object it does not own, a role attribute `set_ws_role_nologin` does not reset). */
  unrepairable: string[];
}

/** The role DDL statements: calls of the SECURITY DEFINER functions of 0001_init (owned by wb_role_admin, executable by wb_ddl). */
function ensureRoleSql(role: string): string {
  return `select private.ensure_ws_role('${uuidOfRole(role)}'::uuid)`;
}
function setRoleNologinSql(role: string): string {
  return `select private.set_ws_role_nologin('${uuidOfRole(role)}'::uuid)`;
}

/**
 * The statements that bring the role to the expected state, from the facts only. Every statement names the role (checked
 * against `wb_ws_<32 hex>`), the workspace schema (`data_<key>`) or a catalog row this role was found to hold a grant on, and
 * a revoke outside the workspace schema is issued only for objects wb_ddl owns (it cannot revoke on anyone else's).
 */
export function repairPlan(f: RoleFacts, opts: { createMissing: boolean }): RepairPlan {
  if (!ROLE_RE.test(f.roleName) || !SCHEMA_RE.test(f.schemaName)) throw new Error('db role: bad role or schema name');
  const role = f.roleName;
  const s = qi(f.schemaName);
  const steps: RepairStep[] = [];
  const unrepairable: string[] = [];
  if (!f.role.exists) {
    if (!opts.createMissing) return { steps, unrepairable: [`role ${role} is missing`] };
    steps.push({ label: `create role ${role}`, sql: ensureRoleSql(role) });
  } else if (f.role.flags.length > 0) {
    steps.push({ label: `alter role ${role} nologin nocreaterole`, sql: setRoleNologinSql(role) });
    const keep = f.role.flags.filter((x) => !['login', 'createrole'].includes(x));
    if (keep.length > 0) unrepairable.push(`role ${role} has ${keep.join(', ')} (not changeable as wb_ddl)`);
  }
  if (!f.schema.exists) return { steps, unrepairable };
  if (f.schema.owner !== 'wb_ddl') {
    unrepairable.push(`schema ${f.schemaName} is owned by ${f.schema.owner}, not wb_ddl`);
    return { steps, unrepairable };
  }
  if (!sameSet(f.schema.actual, f.schema.expected) || !f.role.exists) {
    steps.push({ label: `revoke all on schema ${f.schemaName}`, sql: `revoke all on schema ${s} from ${role}` });
    if (f.schema.expected.length > 0) steps.push({ label: `grant ${list(f.schema.expected)} on schema ${f.schemaName}`, sql: `grant ${privList(f.schema.expected)} on schema ${s} to ${role}` });
  }
  for (const r of f.relations) {
    if (r.owner !== 'wb_ddl') {
      if (!sameSet(r.actual, r.expected)) unrepairable.push(`${r.kind} ${f.schemaName}.${r.name} is owned by ${r.owner}`);
      continue;
    }
    if (sameSet(r.actual, r.expected) && f.role.exists) continue;
    const on = `${relKeyword(r.kind)} ${s}.${qi(r.name)}`;
    steps.push({ label: `revoke all on ${r.kind} ${f.schemaName}.${r.name}`, sql: `revoke all on ${on} from ${role}` });
    if (r.expected.length > 0) steps.push({ label: `grant ${list(r.expected)} on ${r.kind} ${f.schemaName}.${r.name}`, sql: `grant ${privList(r.expected)} on ${on} to ${role}` });
  }
  // default privileges: drop every row of this role that is not the expected one, then (re)state the expected two
  const defaults = f.foreign.filter((x) => x.cls === 'default');
  for (const d of defaults) {
    if (isExpectedDefault(d, f.schemaName)) continue;
    if (d.owner !== 'wb_ddl' || !d.sub || !(d.sub in DEFAULT_OBJECT)) {
      unrepairable.push(foreignLabel(d));
      continue;
    }
    const where = d.ns ? ` in schema ${qi(d.ns)}` : '';
    steps.push({ label: `revoke ${foreignLabel(d)}`, sql: `alter default privileges for role wb_ddl${where} revoke all on ${DEFAULT_OBJECT[d.sub]} from ${role}` });
  }
  for (const [sub, privs] of Object.entries(EXPECTED_DEFAULTS)) {
    const present = defaults.some((d) => isExpectedDefault(d, f.schemaName) && d.sub === sub);
    if (present && f.role.exists) continue;
    steps.push({ label: `default privileges on ${DEFAULT_OBJECT[sub]} in ${f.schemaName}`, sql: `alter default privileges for role wb_ddl in schema ${s} grant ${privList(privs)} on ${DEFAULT_OBJECT[sub]} to ${role}` });
  }
  for (const x of f.foreign) {
    if (x.cls === 'default') continue;
    if (x.owner !== 'wb_ddl') {
      unrepairable.push(foreignLabel(x));
      continue;
    }
    const stmt = revokeForeign(x, role);
    if (stmt) steps.push({ label: `revoke ${foreignLabel(x)}`, sql: stmt });
  }
  return { steps, unrepairable };
}

function revokeForeign(x: ForeignFact, role: string): string | null {
  if (!x.ns) return null;
  switch (x.cls) {
    case 'schema': return `revoke all on schema ${qi(x.ns)} from ${role}`;
    case 'function': return x.name === null ? null : `revoke all on routine ${qi(x.ns)}.${qi(x.name)}(${x.args ?? ''}) from ${role}`;
    case 'column': return x.name === null || x.sub === null ? null : `revoke all (${qi(x.sub)}) on table ${qi(x.ns)}.${qi(x.name)} from ${role}`;
    case 'relation': return x.name === null ? null : `revoke all on ${relKeyword(relationKind(x.sub ?? 'r'))} ${qi(x.ns)}.${qi(x.name)} from ${role}`;
    default: return null;
  }
}

/**
 * Provisioning when a workspace's data schema is created (run by the same executor, as wb_ddl, right after
 * `workspaceSchemaSql`): the role if missing, schema usage, and the default privileges that cover tables and sequences
 * created later. Idempotent; the role DDL is `private.ensure_ws_role` (a concurrent creator is not an error).
 */
export function provisionSql(ws: string, schema: string): string[] {
  const role = roleName(ws);
  if (!SCHEMA_RE.test(schema)) throw new Error('db role: bad schema name');
  const s = qi(schema);
  return [
    ensureRoleSql(role),
    `grant usage on schema ${s} to ${role}`,
    ...Object.entries(EXPECTED_DEFAULTS).map(([sub, p]) => `alter default privileges for role wb_ddl in schema ${s} grant ${privList(p)} on ${DEFAULT_OBJECT[sub]} to ${role}`),
  ];
}

/** Drops the role of a purged workspace (its schema, and the default privileges in it, are already gone). Fails while it still holds a grant elsewhere. */
export function dropRoleSql(ws: string): string {
  return `select private.drop_ws_role('${uuidOfRole(roleName(ws))}'::uuid)`;
}
