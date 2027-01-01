import { COLUMN_KEY_RE, isUuid, type ColumnDTO, type ColumnTypeDescriptor } from '@wb/types';
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import { IDENT_RE } from '../tables/ddl/physical';

// The read surface of the migration key (docs/reference/features/migration-import.md, "Read surface"): pure helpers. A table and a column are
// resolved from the table's own definition only (an allowlist), a column is named by its stored physical name (re-validated, then quoted by
// `sql.id`), and every value is a bound parameter. Nothing here ever puts a caller's string into SQL text, and no refusal repeats a value.

/**
 * Why a column refuses an operation: a protected column (masked, restricted or sealed) refuses `eq` and distinct, and a sealed one (or a
 * calculated one reading a protected column) refuses null and not-null too; a calculated column refuses `eq` and distinct (`column_computed`);
 * a free-text or non-scalar one refuses `eq`.
 */
export type ReadRefusal = 'column_protected' | 'column_computed' | 'eq_not_supported' | 'value_type';

/** A table reference: a uuid (the table id) or a table key. Anything else names no table, so it is never looked up. */
export function tableRefKind(ref: string): 'id' | 'key' | null {
  if (isUuid(ref)) return 'id';
  if (COLUMN_KEY_RE.test(ref)) return 'key';
  return null;
}

/** A column reference is a column key; anything else names no column. */
export function isColumnKey(ref: string): boolean {
  return COLUMN_KEY_RE.test(ref);
}

/** The quoted column of the row table: its stored physical name, re-validated (a generated identifier, never the caller's string). */
export function columnRef(physicalName: string): RawBuilder<unknown> {
  if (!IDENT_RE.test(physicalName)) throw new Error('invalid stored column name');
  return sql.ref(physicalName);
}

/**
 * Is the column protected: its values are sealed (`sensitive`), it has a mask, or some role sees it masked or hidden (`restricted`, from
 * column access). A protected column takes only the null and not-null counts (a sealed one not even those, `presenceRefusal`): an `eq` count or
 * a distinct count would let a caller probe values.
 */
export function isProtected(column: Pick<ColumnDTO, 'type' | 'mask'>, restricted: boolean): boolean {
  return column.type === 'sensitive' || column.mask != null || restricted;
}

/**
 * Can the column take a value probe (`eq` or a distinct count): not a protected column, and not a calculated one (`calc`). A calculated column
 * inherits its inputs' access, so its values could reveal a protected input: it refuses both, whatever it reads.
 */
export function valueRefusal(column: Pick<ColumnDTO, 'type' | 'mask' | 'calc'>, restricted: boolean): ReadRefusal | null {
  if (isProtected(column, restricted)) return 'column_protected';
  if (column.calc != null) return 'column_computed';
  return null;
}

/**
 * Can the column take a null or not-null count: not a sealed column (`sensitive`: the presence of its value is not revealed either, as its
 * row filters take no operator at all), and not a calculated column that reads a protected column (`readsProtected`, transitively). A masked or
 * restricted column does: its mask shows whether a value is there, and the key's minter is an owner, who sees the column.
 */
export function presenceRefusal(column: Pick<ColumnDTO, 'type'>, readsProtected: boolean): ReadRefusal | null {
  return column.type === 'sensitive' || readsProtected ? 'column_protected' : null;
}

/** Free text: compared as a whole it is a probe, not a check. */
const FREE_TEXT_TYPES: ReadonlySet<string> = new Set(['long_text']);

/** Can the column take an `eq` count at all: a value probe (`valueRefusal`) on a scalar with a compare family, not free text (long text, json, arrays and sealed columns cannot). */
export function eqRefusal(column: Pick<ColumnDTO, 'type' | 'mask' | 'calc'>, d: ColumnTypeDescriptor, restricted: boolean): ReadRefusal | null {
  const v = valueRefusal(column, restricted);
  if (v) return v;
  if (FREE_TEXT_TYPES.has(column.type) || d.storage.shape !== 'scalar' || d.storage.compare === 'none') return 'eq_not_supported';
  return null;
}

const NUMERIC_RE = /^-?\d{1,30}(\.\d{1,30})?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

function validDate(v: string): boolean {
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/**
 * The `eq` predicate of a column that can take one (`eqRefusal` is null), with the value bound and cast to the column's compare family; `null`
 * when the value does not fit that family (`value_type`). The value is checked here so a cast can never fail in the database. Text columns
 * compare as the row filters do: an option column (select, status) raw, every other text column case-insensitively.
 */
export function eqPredicate(col: RawBuilder<unknown>, d: ColumnTypeDescriptor, value: string | number | boolean): RawBuilder<SqlBool> | null {
  switch (d.storage.compare) {
    case 'text_ci':
      if (typeof value !== 'string') return null;
      return d.facet.label === 'option' ? sql<SqlBool>`${col} = ${value}::text` : sql<SqlBool>`lower(${col}) = lower(${value}::text)`;
    case 'numeric': {
      // a JSON number as JavaScript writes it (Postgres reads the exponent form too), or a plain decimal string
      const s = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' && NUMERIC_RE.test(value) ? value : null;
      if (s === null) return null;
      return sql<SqlBool>`${col} = ${s}::numeric`;
    }
    case 'date':
      if (typeof value !== 'string' || !validDate(value)) return null;
      return sql<SqlBool>`${col} = ${value}::date`;
    case 'timestamptz':
      if (typeof value !== 'string' || !DATETIME_RE.test(value) || Number.isNaN(Date.parse(value)) || !validDate(value.slice(0, 10))) return null;
      return sql<SqlBool>`${col} = ${value}::timestamptz`;
    case 'boolean':
      if (typeof value !== 'boolean') return null;
      return sql<SqlBool>`${col} = ${value}::boolean`;
    case 'uuid':
      if (typeof value !== 'string' || !isUuid(value)) return null;
      return sql<SqlBool>`${col} = ${value}::uuid`;
    default:
      return null;
  }
}

/** A workflow reference: a uuid is the workflow id, anything else its key (a bound parameter, so any string just names no workflow or one). */
export function workflowRefKind(ref: string): 'id' | 'key' {
  return isUuid(ref) ? 'id' : 'key';
}

/**
 * The runs by state key: every state of the workflow's definition (0 when no run is in it), then every other key a run is in, each counted once,
 * keys in code-point order; `count` is their sum. The record has no prototype, so a state named like an `Object` member is just a key.
 */
export function runCountsByState(definition: readonly string[], counted: readonly { key: string; n: number }[]): { count: number; byState: Record<string, number> } {
  const n = new Map<string, number>();
  for (const k of definition) n.set(k, 0);
  for (const c of counted) n.set(c.key, (n.get(c.key) ?? 0) + c.n);
  const byState = Object.create(null) as Record<string, number>;
  let count = 0;
  for (const k of [...n.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    byState[k] = n.get(k)!;
    count += n.get(k)!;
  }
  return { count, byState };
}

/** The legacy ids of a request, each once, in the order first named. */
export function distinctIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}
