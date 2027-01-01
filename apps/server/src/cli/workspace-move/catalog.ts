import { EXCLUDED, EXCLUDED_CLASSES, INCLUDED } from './table-lists';
import { TRIGGERS } from './triggers';
import { MoveError } from './errors';

/** One column of an ordinary table of a platform schema (any schema not in NON_PLATFORM_SCHEMAS), as the catalog reports it. */
export interface CatalogColumn {
  table: string; // schema.name
  column: string;
  generated: boolean;
  /** The column type as `format_type` writes it (`uuid`, `uuid[]`, `text`...). */
  type?: string;
  /** The tables the foreign keys on this column point at (schema.name, comma separated), or null. */
  fk?: string | null;
  /** The same, for the foreign keys that are checked at each statement (not `initially deferred`): the order rows must be loaded in. */
  fk_now?: string | null;
}

/**
 * Schemas that hold no platform table: the database's own, the extension and auth stacks, the migration ledger, the local stack's marker (`wb_stack`, made by `scripts/stack.mjs reset` in the same database), and the per-workspace `data_*`
 * schemas (a data table is moved by its own part). A table in any OTHER schema is read here and fails the check until it is placed.
 */
export const NON_PLATFORM_SCHEMAS = [
  'auth', 'extensions', 'wb_migrations', 'wb_stack', 'storage', 'realtime', '_realtime', 'vault', 'graphql', 'graphql_public', 'supabase_functions', 'pgsodium', 'pgsodium_masks', 'net', 'cron', 'pgbouncer',
];
const SCHEMA_FILTER = `n.nspname !~ '^pg_' and n.nspname <> 'information_schema' and n.nspname not like 'data\\_%' and n.nspname <> all (array[${NON_PLATFORM_SCHEMAS.map((x) => `'${x}'`).join(', ')}])`;

/** Every column of every ordinary table outside the non-platform schemas (pg_catalog: information_schema hides columns without a grant). */
export const CATALOG_SQL = `select n.nspname || '.' || c.relname as "table", a.attname as "column", a.attgenerated <> '' as generated,
  pg_catalog.format_type(a.atttypid, null) as type,
  (select string_agg(distinct rn.nspname || '.' || rc.relname, ',') from pg_catalog.pg_constraint k join pg_catalog.pg_class rc on rc.oid = k.confrelid
     join pg_catalog.pg_namespace rn on rn.oid = rc.relnamespace where k.contype = 'f' and k.conrelid = c.oid and a.attnum = any (k.conkey)) as fk,
  (select string_agg(distinct rn.nspname || '.' || rc.relname, ',') from pg_catalog.pg_constraint k join pg_catalog.pg_class rc on rc.oid = k.confrelid
     join pg_catalog.pg_namespace rn on rn.oid = rc.relnamespace where k.contype = 'f' and not k.condeferred and k.conrelid = c.oid and a.attnum = any (k.conkey)) as fk_now
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
 where ${SCHEMA_FILTER} and c.relkind in ('r', 'p') and not c.relispartition
 order by 1, a.attnum`;

/** One trigger of an ordinary table of a platform schema (internal triggers, the ones behind foreign keys, are not listed). */
export interface CatalogTrigger {
  table: string; // schema.name
  name: string;
}

export const TRIGGERS_SQL = `select n.nspname || '.' || c.relname as "table", g.tgname as name
  from pg_catalog.pg_trigger g join pg_catalog.pg_class c on c.oid = g.tgrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where not g.tgisinternal and ${SCHEMA_FILTER} and c.relkind in ('r', 'p') and not c.relispartition
 order by 1, 2`;

/** The check that ties `message` of a delivery to the statuses of a row that is still to be sent (`status in (...) = (message is not null)`). */
export const UNSENT_CHECK_SQL = `select pg_catalog.pg_get_constraintdef(k.oid) as def from pg_catalog.pg_constraint k
 where k.conname = 'notification_deliveries_message_open_check' and k.conrelid = 'public.notification_deliveries'::regclass`;

/** The statuses the check names, read from its definition (`ARRAY['queued'::text, ...]`), so the skip list is built from the constraint and not copied by hand. */
export function unsentStatuses(def: string): string[] {
  const list = /ARRAY\[([^\]]*)\]/.exec(def)?.[1];
  const statuses = list ? [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]!) : [];
  if (statuses.length === 0) throw new MoveError('constraint_unreadable', 'the unsent-delivery check names no statuses');
  return statuses;
}

/** Tables a move never carries, whatever else changes: the workspace's key material, stored secrets, and everything of `identity` (people go through people.json). */
export const NEVER_INCLUDED = ['private.workspace_keys', 'private.secrets'];
const NEVER_INCLUDED_SCHEMAS = ['identity'];

/** A table that must stay off INCLUDED (default: the current one) and is on it. */
export function neverIncludedProblems(included: string[] = Object.keys(INCLUDED)): string[] {
  return included
    .filter((t) => NEVER_INCLUDED.includes(t) || NEVER_INCLUDED_SCHEMAS.some((s) => t.startsWith(`${s}.`)))
    .map((t) => `table ${t} must never be on INCLUDED: it holds key material, secrets or identity`);
}

/**
 * The problems between the lists and the catalog; empty means every table and column is placed. A table with a `workspace_id`
 * column that is on no list says so by name, so the person who added it knows which file to edit.
 */
export function catalogProblems(columns: CatalogColumn[], triggers?: CatalogTrigger[]): string[] {
  const problems: string[] = neverIncludedProblems();
  const byTable = new Map<string, Map<string, CatalogColumn>>();
  for (const c of columns) {
    if (!byTable.has(c.table)) byTable.set(c.table, new Map());
    byTable.get(c.table)!.set(c.column, c);
  }
  for (const [table, cols] of byTable) {
    const inc = INCLUDED[table];
    const exc = EXCLUDED[table];
    if (inc && exc) {
      problems.push(`table ${table} is on both lists`);
      continue;
    }
    if (!inc && !exc) {
      problems.push(
        cols.has('workspace_id')
          ? `table ${table} has a workspace_id column and is on no list: add it to table-lists.ts (INCLUDED, or EXCLUDED with a class)`
          : `table ${table} is on no list: add it to table-lists.ts`,
      );
      continue;
    }
    if (!inc) continue;
    const placed = new Map<string, string>();
    const place = (names: string[], kind: string) => {
      for (const n of names) {
        if (placed.has(n)) problems.push(`column ${table}.${n} is listed as ${placed.get(n)} and as ${kind}`);
        placed.set(n, kind);
        if (!cols.has(n)) problems.push(`column ${table}.${n} is listed (${kind}) but not in the catalog`);
      }
    };
    place(Object.keys(inc.drop ?? {}), 'drop');
    place(inc.user ?? [], 'user');
    place(inc.generated ?? [], 'generated');
    for (const n of inc.generated ?? []) if (cols.has(n) && !cols.get(n)!.generated) problems.push(`column ${table}.${n} is listed as generated but is not generated in the catalog`);
    if (inc.skipRows && !cols.has(inc.skipRows.column)) problems.push(`column ${table}.${inc.skipRows.column} is listed (skipRows) but not in the catalog`);
    for (const n of inc.orderBy ?? []) if (!cols.has(n)) problems.push(`column ${table}.${n} is listed (orderBy) but not in the catalog`);
    for (const n of inc.noChecksum ?? []) if (!cols.has(n)) problems.push(`column ${table}.${n} is listed (noChecksum) but not in the catalog`);
    for (const [name, col] of cols) {
      if (col.generated && placed.get(name) !== 'generated') problems.push(`column ${table}.${name} is generated and not listed as generated`);
    }
  }
  for (const table of [...Object.keys(INCLUDED), ...Object.keys(EXCLUDED)]) {
    if (!byTable.has(table)) problems.push(`table ${table} is listed but not in the catalog`);
  }
  if (triggers) problems.push(...triggerProblems(triggers));
  return problems;
}

/** A trigger on an included table must be in triggers.ts (by name and table); a listed one must exist. Triggers of excluded tables are not asked about. */
function triggerProblems(triggers: CatalogTrigger[]): string[] {
  const problems: string[] = [];
  const listed = new Set(TRIGGERS.flatMap((t) => t.tables.map((table) => `${table}.${t.name}`)));
  const found = new Set<string>();
  const existing = new Set(triggers.map((g) => `${g.table}.${g.name}`));
  for (const g of triggers) {
    if (!INCLUDED[g.table]) continue;
    const key = `${g.table}.${g.name}`;
    found.add(key);
    if (!listed.has(key)) problems.push(`trigger ${key} is on an included table and is not in triggers.ts: add it with the import's handling`);
  }
  for (const key of listed) {
    if (found.has(key)) continue;
    problems.push(
      existing.has(key)
        ? `trigger ${key} is listed in triggers.ts but its table is no longer an included table: remove the entry`
        : `trigger ${key} is listed in triggers.ts but not in the catalog`,
    );
  }
  return problems;
}

/** The kind of one column of an included table: everything not named is a plain copy. */
export function columnKind(table: string, column: string): 'copy' | 'drop' | 'user' | 'generated' {
  const t = INCLUDED[table];
  if (!t) throw new MoveError('table_not_included', `table ${table} is not an included table`);
  if (t.drop && column in t.drop) return 'drop';
  if (t.user?.includes(column)) return 'user';
  if (t.generated?.includes(column)) return 'generated';
  return 'copy';
}

export { EXCLUDED_CLASSES };
