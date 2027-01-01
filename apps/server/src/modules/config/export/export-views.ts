import type { ViewFile } from '@wb/config-format';
import { SYSTEM_COLUMN_KEYS, isFilterGroup, type FilterItem, type SortSpec } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { readStoredSorts } from '../../rows/query/params';

interface ViewRow {
  table_id: string;
  key: string | null;
  name: string;
  is_default: boolean;
  filters: FilterItem[] | null;
  sort: SortSpec | SortSpec[] | null;
  search: string | null;
  columns: ViewFile['columns'] | null;
  group_by: string | null;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A key from a name, for a shared view saved before views carried keys: lower case, `a-z0-9_-`, 64 characters at most. */
export function slugKey(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 60);
  return s === '' ? 'view' : s;
}

/** What the views export needs to know of a column: its type and whether the rows export drops it (masked, restricted, personal type). */
export interface ViewColumn {
  type: string;
  neverInRows: boolean;
}

/** Types whose filter values are people or row ids: never written to a file. */
const PERSONAL_FILTER_TYPES: ReadonlySet<string> = new Set(['member', 'created_by', 'updated_by', 'link']);

/**
 * Shared views by table id and view key. Personal views never leave the workspace. Filters, sorts, columns and the grouping that name a
 * column the table no longer has are dropped (the builder prunes them at read time, so a file must not keep them either).
 * Filters on a member, created_by, updated_by or link column (a user or row id) and on a column the rows export drops are dropped too, and a
 * group `any` goes whole if one member goes. `search` is never written: free text can carry a plate number, a name or a phone number.
 */
export async function exportViews(tx: Transaction<DB>, ws: string, columns: ReadonlyMap<string, ReadonlyMap<string, ViewColumn>>): Promise<Map<string, Record<string, ViewFile>>> {
  const rows = (
    await sql<ViewRow>`
      select table_id, key, name, is_default, filters, sort, search, columns, group_by #>> '{}' as group_by
        from public.table_views where workspace_id = ${ws}::uuid and scope = 'shared' and owner_id is null`.execute(tx)
  ).rows;
  // The `-2` suffix of legacy views without a key and with the same name must not depend on ids (they differ between environments), nor on
  // the database collation: order by name, then by the serialised content (jsonb serialises keys in a fixed order).
  const content = (r: ViewRow): string => JSON.stringify([r.filters, r.sort, r.columns, r.group_by, r.search, r.is_default]);
  rows.sort((a, b) => byText(a.name, b.name) || byText(content(a), content(b)));
  const out = new Map<string, Record<string, ViewFile>>();
  for (const r of rows) {
    const live = columns.get(r.table_id);
    if (!live) continue; // a table that is not exported (archived)
    const ok = (k: string): boolean => live.has(k) || (SYSTEM_COLUMN_KEYS as readonly string[]).includes(k);
    const keepFilter = (k: string): boolean => {
      const c = live.get(k);
      return ok(k) && !(c?.neverInRows ?? false) && !PERSONAL_FILTER_TYPES.has(c?.type ?? k);
    };
    const views = out.get(r.table_id) ?? {};
    out.set(r.table_id, views);
    let key = r.key ?? slugKey(r.name);
    for (let n = 2; views[key] !== undefined; n++) key = `${slugKey(r.key ?? r.name)}-${n}`;
    const filters = (r.filters ?? [])
      .map((f): FilterItem | null => (isFilterGroup(f) ? (f.any.every((c) => keepFilter(c.column)) ? f : null) : keepFilter(f.column) ? f : null))
      .filter((f): f is FilterItem => f !== null);
    views[key] = {
      key,
      name: r.name,
      ...(r.is_default ? { isDefault: true } : {}),
      filters,
      sorts: readStoredSorts(r.sort).filter((s) => ok(s.column)),
      columns: (r.columns ?? []).filter((c) => ok(c.key)),
      ...(r.group_by !== null && ok(r.group_by) ? { groupBy: r.group_by } : {}),
    };
  }
  return out;
}
