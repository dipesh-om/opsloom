import { isFilterGroup, type FilterItem } from '@wb/types';
import type { ResolvedDefinition } from './definition';

/**
 * (Follow-up 1 of the #141 review) The column ids a stored definition reads, per table id: the refs of dimensions and
 * measures, filter and measure-`where` columns, join links and a state source's status column. Used on every build and
 * refresh to re-check the owner's CURRENT access, so a column the owner lost cannot keep being baked into the view.
 * `only` splits what the measures read ('measures') from everything else ('rest': dimensions, filters, join links, a state source's status column).
 */
export function columnsReadByTable(def: ResolvedDefinition, only: 'all' | 'measures' | 'rest' = 'all'): Map<string, Set<string>> {
  const tableOfAlias = new Map<string, string>([['source', def.source.tableId]]);
  for (const j of def.joins) tableOfAlias.set(j.as, j.tableId);
  const out = new Map<string, Set<string>>();
  const add = (tableId: string | undefined, colId: string): void => {
    if (!tableId || colId === 'id') return;
    if (!out.has(tableId)) out.set(tableId, new Set());
    out.get(tableId)!.add(colId);
  };
  const ref = (r: string | undefined): void => {
    if (!r || r.startsWith('state.')) return;
    const dot = r.indexOf('.');
    if (dot < 0) add(def.source.tableId, r);
    else add(tableOfAlias.get(r.slice(0, dot)), r.slice(dot + 1));
  };
  const filters = (items: readonly FilterItem[] | undefined): void => {
    for (const it of items ?? []) {
      if (isFilterGroup(it)) filters(it.any);
      else ref(it.column);
    }
  };
  if (only !== 'measures') {
    if (def.source.kind === 'state_time') add(def.source.tableId, def.source.statusColumnId);
    for (const j of def.joins) add(tableOfAlias.get(j.from), j.linkColumnId);
    for (const d of def.dimensions) ref(d.ref);
    filters(def.filters);
  }
  if (only !== 'rest') {
    for (const m of def.measures) {
      if ('ref' in m) ref(m.ref);
      if ('where' in m) filters(m.where);
    }
  }
  return out;
}

/** A column the viewer cannot read: `column` is its key, or its id when it no longer resolves. */
export interface HiddenColumn {
  tableId: string;
  column: string;
}

/** Fail closed: a column is readable only when the level map lists it and the level is not 'hidden'. */
export function isHiddenLevel(level: string | undefined): boolean {
  return level === undefined || level === 'hidden';
}

/**
 * The ONE hidden-column check, used by the read path (the viewer) and the build and refresh path (the owner), and it
 * fails closed: a read column is hidden when its level is 'hidden', when the level map has no entry for its key (the map
 * lists every column, so a gap is a bug), when its id no longer resolves to a key, or when the table has no level map at
 * all (it could not be loaded or viewed). `levelsByTable` is `effectiveAccess(...).columns` per table id.
 */
export function hiddenColumnsRead(
  def: ResolvedDefinition,
  levelsByTable: ReadonlyMap<string, Readonly<Record<string, string>>>,
  keyOf: (tableId: string, columnId: string) => string | undefined,
  only: 'all' | 'measures' | 'rest' | ReadonlyMap<string, ReadonlySet<string>> = 'all',
): HiddenColumn[] {
  const hit: HiddenColumn[] = [];
  for (const [tableId, cols] of typeof only === 'string' ? columnsReadByTable(def, only) : only) {
    const levels = levelsByTable.get(tableId);
    for (const c of cols) {
      const key = keyOf(tableId, c);
      if (key === undefined || levels === undefined || isHiddenLevel(levels[key])) hit.push({ tableId, column: key ?? c });
    }
  }
  return hit.sort((x, y) => `${x.tableId}.${x.column}`.localeCompare(`${y.tableId}.${y.column}`));
}
