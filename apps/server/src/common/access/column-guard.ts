// The one hidden-column contract (02-interfaces.md §3 AccessModule, C9/K-5): used by A, B, D, E, L, O, P and here.
// Track A owns this file per the interface decision, but A creates it as Task 12 (shared with K, B), which has not
// merged yet (A1/#17 only brought Tasks 1-6) — so there is no A version to take here. This is still K's own file,
// written early to exactly the 02 signatures (03 "Track K notes"); it will be a real add/add conflict, resolved by
// taking A's side, whenever A's Task 12 lands.
//
// "Highest level wins" (Review Focus 5): a column hidden for one role but readable via another the subject holds
// stays readable — column levels are a union, never a deny — so these helpers only ever consult the already-resolved
// `EffectiveAccess.columns` (the union `AccessService.effectiveAccess` computed), never a single role's grant.
import type { CellValue, ColumnDTO, EffectiveAccess, TableMeta } from '@wb/types';
import { PlatformError } from '../errors';
import { isHidden, isVisible, levelOf } from './column-levels';

/** The table's columns the subject may read at all (level ≠ 'hidden'), in table order. Soft-deleted columns never appear. */
export function visibleColumns(access: EffectiveAccess, table: TableMeta): ColumnDTO[] {
  return [...table.columnsByKey.values()].filter((c) => !c.deletedAt && isVisible(access.columns, c.key));
}

/** Drops every key whose column is hidden for `access`; unknown keys are dropped too (never leaked). */
export function stripHidden(values: Record<string, CellValue>, access: EffectiveAccess): Record<string, CellValue> {
  const out: Record<string, CellValue> = {};
  for (const [key, value] of Object.entries(values)) {
    if (isVisible(access.columns, key)) out[key] = value;
  }
  return out;
}

/** Throws `hidden_column` (422) for the first key the subject cannot read at all. */
export function assertReadable(access: EffectiveAccess, keys: string[]): void {
  for (const key of keys) {
    if (isHidden(access.columns, key)) {
      throw new PlatformError('hidden_column', `Column "${key}" is hidden`, { column: key });
    }
  }
}

/** Throws `column_hidden` (hidden) or `column_read_only` (readable but not editable, incl. status/system columns). */
export function assertWritable(access: EffectiveAccess, keys: string[]): void {
  for (const key of keys) {
    const level = levelOf(access.columns, key);
    if (level === 'hidden') throw new PlatformError('column_hidden', `Column "${key}" is hidden`, { column: key });
    if (level === 'read') throw new PlatformError('column_read_only', `Column "${key}" is read-only`, { column: key });
  }
}
