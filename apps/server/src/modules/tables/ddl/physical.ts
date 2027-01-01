import { isUuid, reservedKeyReason, type TableMeta } from '@wb/types';
import { type RawBuilder, sql, type SqlBool } from 'kysely';
import { PlatformError } from '../../../common/errors';

// Generated Postgres identifiers for builder tables. Since the flip (readable physical names, supersedes D1/D8) a table
// and a column are named by their validated key (`data_tables.physical_name`, `data_columns.physical_name`; read the
// STORED name, never recompute it) and the schema is `data_<workspace key>`. What is still derived from a UUID: the
// shadow column `n_<hex>`, the tombstone `d_<hex>`, sequences and index/constraint/trigger names. Every result is asserted
// against IDENT_RE before it is returned or quoted.

export const IDENT_RE = /^[a-z0-9_]{1,63}$/;
const HEX32_RE = /^[0-9a-f]{32}$/;

function assertIdent(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`invalid generated identifier: ${JSON.stringify(name)}`);
  return name;
}

/** Lower-case 32-hex form of a UUID; throws on anything that is not a UUID. */
export function uuidHex(id: string): string {
  if (!isUuid(id)) throw new Error(`not a uuid: ${JSON.stringify(id)}`);
  return id.toLowerCase().replace(/-/g, '');
}

/** Accepts a UUID or its 32-hex form (as used by index names). */
function hexOf(idOrHex: string): string {
  if (typeof idOrHex === 'string' && HEX32_RE.test(idOrHex)) return idOrHex;
  return uuidHex(idOrHex);
}

const WORKSPACE_KEY_RE = /^[a-z][a-z0-9_]{0,57}$/;

/** `data_<workspace key>` (the key is validated: `^[a-z][a-z0-9_]{0,57}$`, so the name is at most 63 bytes). */
export function schemaName(workspaceKey: string): string {
  if (typeof workspaceKey !== 'string' || !WORKSPACE_KEY_RE.test(workspaceKey)) {
    throw new Error(`invalid workspace key: ${JSON.stringify(workspaceKey)}`);
  }
  return assertIdent(`data_${workspaceKey}`);
}

/**
 * `d_<column hex>`: the tombstone name of a soft-deleted column. Deleting renames the physical column to it (freeing the
 * key); the purge drops it. `d_` is a generated prefix, so no key can collide with it.
 */
export function deletedColumnName(columnId: string): string {
  return assertIdent(`d_${uuidHex(columnId)}`);
}

/**
 * `n_<column hex>`: the shadow column of a shadow-column type change (Task 15b). It is never in the trigger config's `keys`, so `wb_row_before` / `wb_row_after` ignore it and backfilling it bumps no version and writes no history.
 */
export function shadowColumnName(columnId: string): string {
  return assertIdent(`n_${uuidHex(columnId)}`);
}

/** `wb_shadow_<column hex>`: both the BEFORE trigger and its function (in the workspace schema) that keep `n_<hex>` current. */
export function shadowTriggerName(columnId: string): string {
  return assertIdent(`wb_shadow_${uuidHex(columnId)}`);
}

/** Temporary name of an index built on the shadow column: the final name plus `_n` (`ix_<hex>_b_n`, `ux_<hex>_n`). */
export function shadowIndexName(columnId: string, kind: 'b' | 'trgm' | 'gin' | 'ux'): string {
  return assertIdent(`${indexName(uuidHex(columnId), kind)}_n`);
}

/** `s_<table hex>`: the table's row_no sequence (Rev 7 H4). */
export function sequenceName(tableId: string): string {
  return assertIdent(`s_${uuidHex(tableId)}`);
}

/** `cs_<column hex>`: the sequence behind a code_sequence column (MIG1-T6); private.code_seq_sync derives the same name. */
export function codeSequenceName(columnId: string): string {
  return assertIdent(`cs_${uuidHex(columnId)}`);
}

export type IndexKind =
  | 'b'
  | 'trgm'
  | 'gin'
  | 'ux'
  | 'row_no'
  | 'ext'
  | 'search'
  | 'created_at'
  | 'updated_at'
  | 'created_by'
  | 'updated_by';

const INDEX_KINDS: ReadonlySet<string> = new Set<IndexKind>([
  'b', 'trgm', 'gin', 'ux', 'row_no', 'ext', 'search', 'created_at', 'updated_at', 'created_by', 'updated_by',
]);

/**
 * Index names: column indexes `ix_<column hex>_{b|trgm|gin}`, the column unique index `ux_<column hex>`, table
 * indexes `ux_<table hex>_{row_no|ext}` (unique) and `ix_<table hex>_{search|created_at|…}`.
 */
export function indexName(columnOrTableHex: string, kind: IndexKind): string {
  if (!INDEX_KINDS.has(kind)) throw new Error(`unknown index kind: ${JSON.stringify(kind)}`);
  const hex = hexOf(columnOrTableHex);
  if (kind === 'ux') return assertIdent(`ux_${hex}`);
  if (kind === 'row_no' || kind === 'ext') return assertIdent(`ux_${hex}_${kind}`);
  return assertIdent(`ix_${hex}_${kind}`);
}

export type ConstraintKind = 'opts' | 'req' | 'fk' | 'uq';

/** `ck_<column hex>_opts` (choice check), `ck_<column hex>_req` (non-empty check), `fk_<column hex>` (link FK), `uq_<column hex>` (unique constraint attached `USING INDEX ux_<hex>`, Task 15a). */
export function constraintName(columnId: string, kind: ConstraintKind): string {
  const hex = hexOf(columnId);
  if (kind === 'fk') return assertIdent(`fk_${hex}`);
  if (kind === 'uq') return assertIdent(`uq_${hex}`);
  if (kind === 'opts' || kind === 'req') return assertIdent(`ck_${hex}_${kind}`);
  throw new Error(`unknown constraint kind: ${JSON.stringify(kind)}`);
}

/** Double-quotes a generated identifier (it is re-validated, so nothing else can be quoted). */
export function quoteIdent(name: string): string {
  return `"${assertIdent(name)}"`;
}

/**
 * `"<schema>"."<name>"` quoted, both validated. For DDL generators and sequences only (a statement that reads or writes
 * rows names its table through `tableRef`, with the guard). DDL runs under the table's exclusive advisory lock, which
 * is what keeps its names current.
 */
export function qualifiedName(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

/** What a DDL builder needs to name a table: its id (index/sequence names), and its stored schema and physical name. */
export type TableNames = { id: string; schema: string; physicalName: string } | (Pick<TableMeta, 'schema' | 'physicalName'> & { table: { id: string } });

export function namesOf(t: TableNames): { id: string; schema: string; physicalName: string } {
  return { id: 'table' in t ? t.table.id : t.id, schema: t.schema, physicalName: t.physicalName };
}

/**
 * The ONE builder of a data-table reference (readable-physical-names spec, "How each query asserts it"). `rel` is the
 * schema-qualified relation; `guard` is `private.assert_schema_version(id, version)`: true, or it raises WB001 (stale
 * names, mapped to 409 `schema_changed` / retried by `TableCatalog.withMeta`). Every statement that reads or writes a
 * data table puts `guard` in its WHERE (`where ${guard} and ...`), once per table it names. Needs READ COMMITTED (WB002).
 *
 * Placement rules (a guard that is not evaluated guards nothing):
 *  - ONE guard per table named ANYWHERE in the statement (joins, subqueries, CTEs, `exists`), ANDed into the OUTERMOST
 *    WHERE (use `guards(...metas)` to build the conjunction, deduped per table id).
 *  - Never inside an ON clause, an OR, a CASE or a correlated subquery / EXISTS: the planner may skip or short-circuit
 *    those (a zero-row outer scan never evaluates them), so the stale names would go unnoticed.
 *  - `INSERT ... VALUES` has no WHERE and cannot carry a guard. Use RowWriter's shared-lock-then-reload pattern
 *    (`assertNoSchemaChange`), or `insert ... select ... where guards(...)`.
 */
export function tableRef(meta: TableRefInput): {
  rel: RawBuilder<unknown>;
  guard: RawBuilder<SqlBool>;
} {
  const m = refSource(meta);
  return {
    rel: sql.id(m.schema, m.physicalName),
    guard: sql<SqlBool>`private.assert_schema_version(${m.id}::uuid, ${m.schemaVersion}::bigint)`,
  };
}

/** A `TableMeta` (its id is `meta.table.id`), or the flat `{id, schema, physicalName, schemaVersion}` shape. */
export type TableRefInput = TableRefSource | { id: string; schema: string; physicalName: string; schemaVersion: number };
type TableRefSource = Pick<TableMeta, 'schema' | 'physicalName' | 'schemaVersion'> & { table: { id: string } };
const refSource = (m: TableRefInput): { id: string; schema: string; physicalName: string; schemaVersion: number } => ({
  id: 'table' in m ? m.table.id : (m as { id: string }).id,
  schema: m.schema,
  physicalName: m.physicalName,
  schemaVersion: m.schemaVersion,
});

/**
 * `tableRef` for the string compilers (`rows/query/compile.ts`, `access/scope/compile.ts`): `rel` is the quoted
 * qualified name, `guard` the function call with its two values passed through the compiler's own placeholder `p`
 * (never inlined). The placement rules of `tableRef` apply: one guard per table named anywhere, ANDed into the
 * OUTERMOST WHERE (`guardsSql`), never inside ON / OR / CASE / a correlated subquery; `INSERT ... VALUES` cannot carry one.
 */
export function tableRefSql(meta: TableRefInput, p: (v: unknown) => string): { rel: string; guard: string } {
  const m = refSource(meta);
  return {
    rel: `${quoteIdent(m.schema)}.${quoteIdent(m.physicalName)}`,
    guard: `private.assert_schema_version(${p(m.id)}::uuid, ${p(m.schemaVersion)}::bigint)`,
  };
}

/**
 * The guards of every table the statement names, ANDed (`g1 and g2`), one per distinct table id (the first meta of an id
 * wins). Put the result in the OUTERMOST WHERE: `where ${guards(a, b)} and ...`. At least one meta is required.
 */
export function guards(...metas: TableRefInput[]): RawBuilder<SqlBool> {
  const parts = distinctRefs(metas).map((m) => tableRef(m).guard);
  return sql<SqlBool>`(${sql.join(parts, sql` and `)})`;
}

/** `guards` for the string compilers: the guards ANDed, values passed through the compiler's placeholder `p`. */
export function guardsSql(metas: TableRefInput[], p: (v: unknown) => string): string {
  return `(${distinctRefs(metas).map((m) => tableRefSql(m, p).guard).join(' and ')})`;
}

function distinctRefs(metas: TableRefInput[]): TableRefInput[] {
  if (metas.length === 0) throw new Error('guards: at least one table is required');
  const seen = new Map<string, TableRefInput>();
  for (const m of metas) {
    const id = refSource(m).id;
    if (!seen.has(id)) seen.set(id, m);
  }
  return [...seen.values()];
}

/**
 * A SQL string literal, independent of standard_conforming_strings (same rule as pg's escapeLiteral: quotes doubled;
 * with a backslash present, E-syntax and doubled backslashes). NUL cannot be stored in Postgres text and is refused.
 */
export function quoteLiteral(value: string): string {
  if (typeof value !== 'string') throw new Error('quoteLiteral expects a string');
  if (value.includes('\u0000')) throw new Error('literal contains NUL');
  const quoted = value.replace(/'/g, "''");
  if (!value.includes('\\')) return `'${quoted}'`;
  return `E'${quoted.replace(/\\/g, '\\\\')}'`;
}

/**
 * Fail-closed key rule (readable-physical-names spec, "Forbidden keys"): `422 validation_failed` "<key> is reserved"
 * when the key breaks the pattern, is a fixed column, a SQL word or a generated prefix, or is `constructor`. Called by
 * `createTable` and `checkAddColumn`, so it holds even when the controller pipe is bypassed.
 */
export function assertPhysicalKey(kind: 'table' | 'column', key: string): void {
  const why = reservedKeyReason(kind, key);
  if (why) {
    throw new PlatformError('validation_failed', `${key} is reserved`, { issues: [{ path: ['key'], message: `${key} is reserved` }], reason: why });
  }
}

/** `"<schema>"."<physical table>"`: the schema-qualified, quoted relation of a table's meta (report matviews and compiler). */
export function matviewRelSql(meta: { schema: string; physicalName: string }): string {
  return `${quoteIdent(meta.schema)}.${quoteIdent(meta.physicalName)}`;
}
