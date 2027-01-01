import type { CellValue } from '../cells.ts';
import type { ColumnDTO } from '../columns.ts';
import { COLUMN_TYPES } from '../column-types/registry.ts';

// Typed contracts (D13): validation and coercion of one cell write (spec §2.13.3). A view over the column type
// registry (Rev 7 H10): the rules live in each descriptor's validate(column, value) (column-types/builtins.ts).

export type CellResult = { ok: true; value: CellValue } | { ok: false; message: string };

/**
 * Validates and coerces a value written to `column`: status columns are written only by the engine and system columns
 * are read-only; null, undefined, '' and [] are empty (→ null, or 'Required'); strings are trimmed except for text and
 * long_text; numbers accept ASCII numeric strings; phone is stored as digits with a leading '+' if given; datetime is
 * stored as a UTC ISO timestamp (no zone means UTC); member and link take a uuid (lowercased); multi_select is deduped;
 * file keeps only the FileRef fields. Membership, link targets and file ownership are checked by the service.
 */
export function validateCell(column: ColumnDTO, value: unknown): CellResult {
  return COLUMN_TYPES.get(column.type).validate(column, value);
}
