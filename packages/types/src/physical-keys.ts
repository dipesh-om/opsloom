// Reserved physical keys (readable-physical-names spec, "Forbidden keys"). Pure rule, shared by the server and the
// seed scripts. Fails closed: a key is usable only when `reservedKeyReason` returns null.

/** Table and column keys: `^[a-z][a-z0-9_]{0,62}$` (same as `COLUMN_KEY_RE`). */
export const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
/** Tables use the same pattern. */
export const TABLE_KEY_RE = KEY_RE;

/** Fixed physical columns of every builder table; not allowed as column keys. */
export const FIXED_COLUMN_KEYS: readonly string[] = Object.freeze([
  'id', 'row_no', 'created_at', 'created_by', 'updated_at', 'updated_by', 'version', 'archived_at', 'search_text',
  // Postgres system columns: every table has them, so `create table`/`add column` would fail with 42701
  'tableoid', 'xmin', 'cmin', 'xmax', 'cmax', 'ctid',
]);

/** Prefixes of generated names (deleted, shadow, Postgres, sequences, indexes, constraints, platform, report objects). */
export const GENERATED_PREFIXES: readonly string[] = Object.freeze(['d_', 'n_', 'pg_', 's_', 'ix_', 'ux_', 'uq_', 'uk_', 'ik_', 'ck_', 'fk_', 'wb_', 'r_']);

/**
 * Snapshot of `select word from pg_get_keywords() where catcode in ('R','T') order by word` (Postgres 17 on the local
 * stack). An integration test fails if the live server's set is not a subset of this list.
 */
export const RESERVED_SQL_WORDS: readonly string[] = Object.freeze([
  'all',
  'analyse',
  'analyze',
  'and',
  'any',
  'array',
  'as',
  'asc',
  'asymmetric',
  'authorization',
  'binary',
  'both',
  'case',
  'cast',
  'check',
  'collate',
  'collation',
  'column',
  'concurrently',
  'constraint',
  'create',
  'cross',
  'current_catalog',
  'current_date',
  'current_role',
  'current_schema',
  'current_time',
  'current_timestamp',
  'current_user',
  'default',
  'deferrable',
  'desc',
  'distinct',
  'do',
  'else',
  'end',
  'except',
  'false',
  'fetch',
  'for',
  'foreign',
  'freeze',
  'from',
  'full',
  'grant',
  'group',
  'having',
  'ilike',
  'in',
  'initially',
  'inner',
  'intersect',
  'into',
  'is',
  'isnull',
  'join',
  'lateral',
  'leading',
  'left',
  'like',
  'limit',
  'localtime',
  'localtimestamp',
  'natural',
  'not',
  'notnull',
  'null',
  'offset',
  'on',
  'only',
  'or',
  'order',
  'outer',
  'overlaps',
  'placing',
  'primary',
  'references',
  'returning',
  'right',
  'select',
  'session_user',
  'similar',
  'some',
  'symmetric',
  'system_user',
  'table',
  'tablesample',
  'then',
  'to',
  'trailing',
  'true',
  'union',
  'unique',
  'user',
  'using',
  'variadic',
  'verbose',
  'when',
  'where',
  'window',
  'with',
]);

const RESERVED_SET: ReadonlySet<string> = new Set(RESERVED_SQL_WORDS);

export type ReservedKeyReason = 'pattern' | 'fixed' | 'sql_word' | 'prefix' | 'constructor';

/** Why `key` cannot be a physical table or column name, or null when it can. */
export function reservedKeyReason(kind: 'table' | 'column', key: string): ReservedKeyReason | null {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return 'pattern'; // a leading `_` fails the regex, so 'underscore' is reported as 'pattern' (pinned by a test)
  if (kind === 'column' && FIXED_COLUMN_KEYS.includes(key)) return 'fixed';
  if (RESERVED_SET.has(key)) return 'sql_word';
  if (GENERATED_PREFIXES.some((p) => key.startsWith(p))) return 'prefix';
  if (kind === 'column' && key === 'constructor') return 'constructor';
  return null;
}
