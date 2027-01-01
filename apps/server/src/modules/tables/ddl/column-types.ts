import { COLUMN_TYPES, ColumnTypeEnum, type ColumnType } from '@wb/types';

// Column type → Postgres type map (spec §2.3), read from Track M's COLUMN_TYPES registry (Rev 7 H10, OCP): a type
// registered there is created, indexed, made unique and searched with no change here. This is the one place tables DDL
// reads a column's physical type, its indexes, its unique mode and whether it feeds search_text.

export type PhysicalIndexKind = 'btree' | 'trgm' | 'gin';

export interface ColumnPhysical {
  pgType: string;
  /** Per-type indexes: btree is `(c, id)` for keyset paging, trgm is `gin (c gin_trgm_ops)`, gin is `gin (c)`. */
  indexes: readonly PhysicalIndexKind[];
  /** Values feed the row's search_text (private.row_search_text). */
  searchable: boolean;
}

/**
 * The fixed physical column behind each system type (§2.4). The descriptor's storage carries no column name, so this
 * stays A's (five entries, one per `kind: 'system'` built-in).
 */
export const SYSTEM_PHYSICAL = {
  auto_number: 'row_no',
  created_at: 'created_at',
  updated_at: 'updated_at',
  created_by: 'created_by',
  updated_by: 'updated_by',
} as const satisfies Record<string, string>;

export type SystemColumnType = keyof typeof SYSTEM_PHYSICAL;

/**
 * The Postgres type spellings a descriptor's `storage.pgType` may use, since it is embedded verbatim into
 * `alter table … add column` / `alter column … type` (defence in depth: descriptors are code-registered, not user
 * input, but a buggy one must not reach DDL). One lowercase identifier (`text`, `int4`, `numeric`) or one of the
 * multi-word built-in names, then an optional `(p)` / `(p,s)` modifier and an optional `[]`. No other spaces, so
 * e.g. `uuid references x` or `text default 1` cannot pass.
 */
const PG_TYPE_RE =
  /^(?:[a-z][a-z0-9_]{0,62}|double precision|character varying|bit varying|time with(?:out)? time zone|timestamp with(?:out)? time zone)(?:\(\d{1,4}(?:, ?\d{1,4})?\))?(?:\[\])?$/;
const INDEX_KINDS: ReadonlySet<string> = new Set<PhysicalIndexKind>(['btree', 'trgm', 'gin']);

/** The storage facts A's DDL needs of a type, from its descriptor; throws `unknown_column_type: <type>` if unregistered. */
export function physicalOf(type: string): ColumnPhysical {
  const { pgType, indexes, searchable } = COLUMN_TYPES.get(type).storage;
  if (typeof pgType !== 'string' || !PG_TYPE_RE.test(pgType)) throw new Error(`column type ${type}: storage.pgType ${JSON.stringify(pgType)} is not an allowed Postgres type`);
  const badIndex = indexes.find((k) => !INDEX_KINDS.has(k));
  if (badIndex !== undefined) throw new Error(`column type ${type}: unknown index kind ${JSON.stringify(badIndex)}`);
  return { pgType, indexes, searchable };
}

/** The exported record for the built-ins, derived from the registry (not a second source of truth). */
export const COLUMN_PHYSICAL: Readonly<Record<ColumnType, ColumnPhysical>> = Object.fromEntries(
  ColumnTypeEnum.options.map((t) => [t, physicalOf(t)]),
) as Record<ColumnType, ColumnPhysical>;

export function isSystemType(type: string): type is SystemColumnType {
  return COLUMN_TYPES.has(type) && COLUMN_TYPES.get(type).kind === 'system';
}

/** `engine` descriptors (status) are written only by the workflow; builders cannot add or convert to them. */
export function isEngineType(type: string): boolean {
  return COLUMN_TYPES.has(type) && COLUMN_TYPES.get(type).kind === 'engine';
}

export function isSearchable(type: string): boolean {
  return COLUMN_TYPES.has(type) && COLUMN_TYPES.get(type).storage.searchable;
}

/** Unique index expression of a type: `ci_trim` = `lower(btrim(c))`, `exact` = `c`, null = setUnique refused. */
export function uniqueModeOf(type: string): 'ci_trim' | 'exact' | null {
  return COLUMN_TYPES.has(type) ? COLUMN_TYPES.get(type).storage.unique : null;
}

/** Whether a column of this type can be unique (`storage.unique` non-null; checkbox is null in the registry). */
export function canBeUnique(type: string): boolean {
  return uniqueModeOf(type) !== null;
}

/**
 * Whether the type's options carry choices (a `select` family) and so get a `ck_<id>_opts` check. The descriptor has
 * no explicit "takes choices" flag; the option facet is its nearest signal, and the check compares against a
 * `text[]` literal, so the storage must also be text (`compare` `text_ci` scalar or `text_array`): single_select,
 * multi_select and status among the built-ins; a registered option-faceted type on any other storage is not a select.
 */
export function takesChoices(type: string): boolean {
  if (!COLUMN_TYPES.has(type)) return false;
  const d = COLUMN_TYPES.get(type);
  return d.facet.label === 'option' && (d.storage.compare === 'text_ci' || d.storage.compare === 'text_array');
}

/** json-shaped types whose cell is one object, not a list (a location, CE-O4): required means not null, no length check. */
const OBJECT_JSON_TYPES: ReadonlySet<string> = new Set(['location']);

/** Whether the type's cell is a list (`storage.shape` array/json): required means non-empty, not just not null. */
export function isListShape(type: string): boolean {
  return COLUMN_TYPES.has(type) && COLUMN_TYPES.get(type).storage.shape !== 'scalar' && !OBJECT_JSON_TYPES.has(type);
}
