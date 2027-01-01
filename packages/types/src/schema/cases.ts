import type { CellValue } from '../cells.ts';
import type { ColumnDTO, ColumnType } from '../columns.ts';
import type { TypeIssue, TypeSchema } from './model.ts';

// Typed contracts (D13): the shape of the shared validator case file `cases.json` (decision M-2). It pins `validate`
// and `validateCell` for every type and rule (spec §2.9 Tests, §2.13.3); M runs it here, L (functions) and O (forms)
// load the same file through the package subpath export `@wb/types/schema/cases.json`.

/** One `validate(schema, value)` case: ok with an optional expected value, or the exact issues in order. */
export type ValidateCase = { name: string; schema: TypeSchema; value: unknown } & (
  | { ok: true; out?: unknown }
  | { ok: false; issues: TypeIssue[] }
);

/** One `validateCell(column, value)` case; `column` is completed with neutral defaults (key = type). */
export type CellCase = { name: string; column: Partial<ColumnDTO> & { type: ColumnType }; value: unknown } & (
  | { ok: true; out: CellValue }
  | { ok: false; message: string }
);

/** Case names are unique and follow `<type> <valid|invalid|null|empty|required-empty|rule> …`. */
export interface SchemaCaseFile {
  version: 1;
  validate: ValidateCase[];
  validateCell: CellCase[];
}
