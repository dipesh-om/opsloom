import { MAX_KEY_COLUMNS } from '@wb/types';
import { uniqueModeOf, isSystemType } from './column-types';
import { IDENT_RE, qualifiedName, quoteIdent, quoteLiteral, uuidHex, type TableNames, namesOf } from './physical';
import type { PhysicalColumn } from './ddl-builder';

// SP-CB-08 (docs/architecture/design/sp-cb-08-table-keys.md): composite / partial unique keys and plain multi-column indexes on a
// table. Pure SQL generation from generated names, like ddl-builder.ts; the only literal is the optional equality value.

export { MAX_KEY_COLUMNS };

export interface KeyDef {
  /** The `data_table_keys.id` of the key (names the index). */
  id: string;
  unique: boolean;
  /** Adds `archived_at is null`: archived rows neither collide nor are indexed. */
  liveOnly: boolean;
  /** Optional single `column = scalar` filter. */
  where: { column: PhysicalColumn; equals: string | number | boolean } | null;
}

/** `uk_<table hex>_<last 8 hex of the key id>` (unique) or `ik_...` (plain). 44 characters. The tail of a uuid v7 is random; its head is the millisecond clock. */
export function tableKeyIndexName(tableId: string, keyId: string, unique: boolean): string {
  const name = `${unique ? 'uk' : 'ik'}_${uuidHex(tableId)}_${uuidHex(keyId).slice(-8)}`;
  if (!IDENT_RE.test(name)) throw new Error(`invalid generated identifier: ${name}`);
  return name;
}

function physical(col: PhysicalColumn): string {
  if (col.isSystem || isSystemType(col.type)) throw new Error(`system column ${col.key} cannot be part of a key`);
  if (!IDENT_RE.test(col.physicalName)) throw new Error(`column ${col.id}: invalid physical name`);
  return quoteIdent(col.physicalName);
}

function literal(v: string | number | boolean): string {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('key predicate value must be finite');
    return String(v);
  }
  return quoteLiteral(v);
}

/** The index expressions of `cols` in order (a `ci_trim` type through `lower(btrim(c))` for a unique key, as the single-column unique index). */
export function keyExprs(cols: readonly PhysicalColumn[], unique: boolean): string[] {
  if (cols.length === 0 || cols.length > MAX_KEY_COLUMNS) throw new Error(`a key spans 1 to ${MAX_KEY_COLUMNS} columns`);
  if (new Set(cols.map((c) => c.id)).size !== cols.length) throw new Error('a key names a column twice');
  return cols.map((c) => {
    const q = physical(c);
    if (!unique) return q;
    const mode = uniqueModeOf(c.type);
    if (mode === null) throw new Error(`a ${c.type} column cannot be part of a unique key`);
    return mode === 'ci_trim' ? `lower(btrim(${q}))` : q;
  });
}

/** The partial-index conditions of `def`, to be joined with `and`. */
export function keyPredicates(def: Pick<KeyDef, 'liveOnly' | 'where'>): string[] {
  const preds: string[] = [];
  if (def.liveOnly) preds.push('archived_at is null');
  if (def.where) preds.push(`${physical(def.where.column)} = ${literal(def.where.equals)}`);
  return preds;
}

/** `create [unique] index` over `cols` in order. */
export function tableKeySql(table: TableNames, cols: readonly PhysicalColumn[], def: KeyDef): string[] {
  const parts = keyExprs(cols, def.unique);
  const preds = keyPredicates(def);
  const n = namesOf(table);
  const where = preds.length > 0 ? ` where ${preds.join(' and ')}` : '';
  return [`create ${def.unique ? 'unique ' : ''}index ${quoteIdent(tableKeyIndexName(n.id, def.id, def.unique))} on ${qualifiedName(n.schema, n.physicalName)} (${parts.join(', ')})${where}`];
}

export function dropTableKeySql(table: TableNames, keyId: string, unique: boolean): string[] {
  const n = namesOf(table);
  return [`drop index if exists ${qualifiedName(n.schema, tableKeyIndexName(n.id, keyId, unique))}`];
}
