import type { ColumnDTO, ColumnType } from '../columns.ts';
import { COLUMN_TYPES } from '../column-types/registry.ts';
import type { TypeSchema } from './model.ts';

// Typed contracts (D13): the TypeSchema of a column and of a table's row. columnTypeSchema is a view over the column
// type registry (Rev 7 H10): the mapping itself lives in each descriptor's schema(column) (column-types/builtins.ts).

/** Column types written only by the system (their columns have isSystem = true): the registry's `kind: 'system'` built-ins. */
export const SYSTEM_COLUMN_TYPES: readonly ColumnType[] = Object.freeze(
  COLUMN_TYPES.list().filter((d) => d.kind === 'system').map((d) => d.type as ColumnType),
);

/**
 * True when a write (a row form, a sync mapping, an effect or emitter mapping) may set the column: a live-or-not user
 * column that is not a system column. Engine (`status`) columns and `code_sequence` (the database assigns it) are never
 * write targets. One definition, so the pickers and the save-time checks agree.
 */
export function isWriteTarget(c: Pick<ColumnDTO, 'type' | 'isSystem'>): boolean {
  return !c.isSystem && COLUMN_TYPES.get(c.type).kind === 'user' && c.type !== 'code_sequence';
}

/**
 * A `link` id schema (as every descriptor's `schema(column)` returns it) turned into the read shape: `RowDTO`'s
 * `LinkRef {id, title}` (human decision, 2026-09-28). Same nullability as `idSchema`; carries `x-wb-table` across.
 * Module-level export for other schema/*.ts modules; not re-exported from the package index.
 */
export function linkRefSchema(idSchema: TypeSchema): TypeSchema {
  const nullable = Array.isArray(idSchema.type) && idSchema.type.includes('null');
  const s: TypeSchema = {
    type: nullable ? ['object', 'null'] : 'object',
    'x-wb-type': 'link',
    properties: {
      id: { type: 'string', 'x-wb-type': 'text', format: 'uuid' },
      title: { type: ['string', 'null'], 'x-wb-type': 'text' },
    },
    required: ['id', 'title'],
  };
  if (idSchema['x-wb-table'] !== undefined) s['x-wb-table'] = idSchema['x-wb-table'];
  return s;
}

/**
 * The TypeSchema of one column's value. Nullable unless required. `opts.links` (default `'id'`) picks the link
 * shape: `'id'` is the write shape (the target row id, a uuid string, as `validateCell` takes it); `'ref'` is the
 * read shape, `LinkRef {id, title}` (human decision, 2026-09-28), built by `linkRefSchema` from the id schema — every
 * other type is unaffected.
 */
export function columnTypeSchema(column: ColumnDTO, opts?: { links?: 'id' | 'ref' }): TypeSchema {
  const schema = COLUMN_TYPES.get(column.type).schema(column);
  if (opts?.links === 'ref' && schema['x-wb-type'] === 'link') return linkRefSchema(schema);
  return schema;
}

/**
 * The row type of a table: an object keyed by column key (deleted columns omitted). The read shape has every key
 * present (a row carries each of the given columns, null when empty and nullable unless the column is required), so
 * callers pass only the columns the reader can see. `forWrite` gives the write shape: system and status columns
 * dropped, unknown keys refused, and only required columns without a default are required (a create may omit the
 * rest). `opts.links` (default `'id'`) is `columnTypeSchema`'s link shape; `forWrite` always ignores `'ref'` and
 * uses `'id'` — a write always takes the link id, never a `LinkRef`.
 */
export function fromColumns(columns: ColumnDTO[], opts?: { forWrite?: boolean; links?: 'id' | 'ref' }): TypeSchema {
  const forWrite = opts?.forWrite === true;
  const links = forWrite ? 'id' : (opts?.links ?? 'id');
  const properties: Record<string, TypeSchema> = {};
  const required: string[] = [];
  for (const c of columns) {
    if (c.deletedAt !== null) continue;
    if (forWrite && !isWriteTarget(c)) continue; // status (engine), system types and code_sequence
    properties[c.key] = columnTypeSchema(c, { links });
    if (!forWrite || (c.required && c.defaultValue === null)) required.push(c.key);
  }
  const s: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties };
  if (required.length > 0) s.required = required;
  if (forWrite) s.additionalProperties = false;
  return s;
}
