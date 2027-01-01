import type { CellValue } from '../cells.ts';
import type { ColumnDTO } from '../columns.ts';
import type { FilterOp } from '../query/filter-ops.ts';
import type { TypeSchema } from '../schema/model.ts';

// (Rev 7 H10, OCP) One descriptor per column type, read by A (type map, DDL, validation), B (filters, facets, sort,
// CSV), O (forms) and M (codegen): a new column type is one COLUMN_TYPES registration (02 §5, M Task 5a).
// Descriptors are pure (no Node-only APIs, no I/O): they ship to the browser and the QuickJS sandbox too.

export interface FormatContext {
  members?: Map<string, string>; // userId → display name
  timeZone?: string;
  locale?: string;
}

export interface ColumnTypeDescriptor {
  type: string; // the ColumnType for built-ins
  label: string; // "Single select", …
  kind: 'user' | 'engine' | 'system'; // engine = status (written by the workflow only); system = the five system types
  storage: {
    pgType: string; // 'text' | 'numeric' | 'numeric(18,2)' | 'text[]' | 'uuid' | 'jsonb' | … (A's type map, spec §2.3)
    shape: 'scalar' | 'array' | 'json';
    compare: 'text_ci' | 'numeric' | 'date' | 'timestamptz' | 'boolean' | 'uuid' | 'text_array' | 'none'; // filter/sort cast family (B)
    indexes: readonly ('btree' | 'trgm' | 'gin')[];
    searchable: boolean; // feeds search_text
    unique: 'ci_trim' | 'exact' | null; // unique index expression; null = setUnique refused
    sortable: boolean;
  };
  schema(column: ColumnDTO): TypeSchema; // the WbType mapping (columnTypeSchema delegates here)
  filterOps: readonly FilterOp[];
  validate(column: ColumnDTO, value: unknown): { ok: true; value: CellValue } | { ok: false; message: string }; // validateCell delegates here
  format(column: ColumnDTO, value: CellValue, ctx?: FormatContext): string; // display text; '' for null
  csv: {
    encode(column: ColumnDTO, value: CellValue, ctx?: FormatContext): string; // raw cell text (B quotes and guards it)
    decode(column: ColumnDTO, text: string): unknown; // input for validate (CSV import)
  };
  facet: { supported: boolean; unnest: boolean; label: 'raw' | 'option' | 'member' | 'link' | 'boolean' };
}

export interface ColumnTypeRegistry {
  get(type: string): ColumnTypeDescriptor; // throws Error('unknown_column_type: <type>')
  has(type: string): boolean;
  list(): readonly ColumnTypeDescriptor[]; // registration order (built-ins first, ColumnType order)
  register(d: ColumnTypeDescriptor): () => void; // throws duplicate_column_type / invalid_column_type; returns an unregister function (tests)
}
