import type { AccessLevel, TableMeta } from '@wb/types';
import { calcCapped } from '../../common/access/column-levels';
import { calcCapColumns } from './levels';

/**
 * The locked columns plus every calculated column that reads one, at any depth (the full chain walk of `calcCapped`; spec
 * 2026-11-20-state-lock-hidden-reads D11). Pure; lives in the access module because the lock-update warning and the row reads both use it.
 */
export function lockOmitSet(table: TableMeta, locked: ReadonlySet<string>): Set<string> {
  if (locked.size === 0) return new Set();
  const live = [...table.columnsByKey.values()].filter((c) => !c.deletedAt);
  const levels: Record<string, AccessLevel> = {};
  for (const c of live) levels[c.key] = locked.has(c.key) ? 'hidden' : 'edit';
  const capped = calcCapped(levels, calcCapColumns(table, live), new Set());
  return new Set(live.filter((c) => capped[c.key] === 'hidden').map((c) => c.key));
}
