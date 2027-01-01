import type { AccessLevel } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { isHidden } from '../../../common/access/column-levels';

// SLH-E1: the column map a PREDICATE (filter, sort, group, facet, search) is checked against. A column some state of a
// bound workflow hides (and a calculated column over one) is hidden here for a non-exempt actor, on every row whatever its
// state: a per-row answer would let the predicate reveal the value of the rows that keep it. The map is for predicates
// only; the cells a response carries still follow `access.columns` and the per-row drop (row-lock-hidden.ts).

/** The keys a state lock lowered in a predicate map (not the ones the table's own access already hid). */
const STATE_LOCKED = new WeakMap<object, ReadonlySet<string>>();

/** `columns` with `keys` hidden, remembering which of them the table level had NOT already hidden (those answer `reason: 'state_lock'`). */
export function withStateHidden(columns: Record<string, AccessLevel>, keys: ReadonlySet<string>): Record<string, AccessLevel> {
  if (keys.size === 0) return columns;
  const out: Record<string, AccessLevel> = { ...columns };
  const lowered = new Set<string>();
  for (const k of keys) {
    if (!isHidden(columns, k)) lowered.add(k);
    out[k] = 'hidden';
  }
  STATE_LOCKED.set(out, lowered);
  return out;
}

/** `422 hidden_column` for `key`; `details.reason: 'state_lock'` only when a state lock (not the table's own access) hides it. */
export function hiddenColumnError(columns: Record<string, AccessLevel>, key: string, extra: { path?: number[] } = {}): PlatformError {
  const reason = STATE_LOCKED.get(columns)?.has(key) ? { reason: 'state_lock' } : {};
  return new PlatformError('hidden_column', `Hidden column: ${key}`, { column: key, ...reason, ...extra });
}

/** The map a predicate is checked against: `access.predicateColumns` when the reader's access was widened with it, else `access.columns`. */
export const predicateOf = (access: { columns: Record<string, AccessLevel>; predicateColumns?: Record<string, AccessLevel> }): Record<string, AccessLevel> =>
  access.predicateColumns ?? access.columns;
