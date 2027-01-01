import type { ResolvedAccess, TableMeta } from '@wb/types';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { tableRef } from '../../tables/ddl/physical';
import type { PhysicalColumnDTO } from '../../tables/table-catalog';
import { isVisible, scopeWhere, visibleColumns } from './access-scope';
import { behaviourOf, dateText, type CompareFamily } from './column-behaviour';
import { displayId, linkTitleKey } from '../row-mapper';
import type { Actor } from '../../../common/request-context';
import { hiddenAnywhere, hiddenReadKeys, lockDropFor, lockHiddenForRows } from '../row-lock-hidden';

/** date is stored as a plain `date` (no time zone); Postgres text output is ambiguous under node-pg's default Date
 * parser (it reads `YYYY-MM-DD` as *local* midnight), so the query selects it pre-formatted (`to_char`) instead. */
const CAST_EXPR: Partial<Record<CompareFamily, (ref: RawBuilder<unknown>) => RawBuilder<unknown>>> = {
  date: dateText,
};

/** The select expression for one visible column, aliased back to its physical name (so `rec[col.physicalName]` reads it). */
export function selectExprFor(col: PhysicalColumnDTO): RawBuilder<unknown> {
  const ref = sql.ref(`r.${col.physicalName}`);
  const cast = CAST_EXPR[behaviourOf(col).storage.compare];
  const expr = cast ? cast(ref) : ref;
  return sql`${expr} as ${sql.ref(col.physicalName)}`;
}

/** A link target as `hydrateLinkTitles` needs it: the loaded meta and the reader's access to it. */
export type LinkTarget = {
  meta: TableMeta;
  access: ResolvedAccess;
  /** Who reads: a state lock hiding the target's title column on a row's own state applies to this actor (`lockDropFor`). Absent for an engine/system caller. */
  actor?: Pick<Actor, 'kind' | 'apiKeyId'> | undefined;
};

/**
 * The target with its title column hidden for a value SEARCH when some state of a workflow on the target hides it for this actor
 * (the oracle rule: a column hidden in any state is unusable as a predicate, whatever state a row is in).
 */
export async function withSearchableTitle(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: Transaction<any>,
  target: LinkTarget | undefined,
): Promise<LinkTarget | undefined> {
  const title = target ? titleColumnOf(target.meta) : undefined;
  if (!target?.actor || !title || !lockDropFor(target.actor, target.access) || target.meta.table.workflows.length === 0) return target;
  if (!(await hiddenAnywhere(tx, target.meta)).has(title.key)) return target;
  return { ...target, access: { ...target.access, columns: { ...target.access.columns, [title.key]: 'hidden' } } };
}

/** The target's live title column, if its table has one. */
const titleColumnOf = (meta: TableMeta): PhysicalColumnDTO | undefined => [...meta.columnsByKey.values()].find((c) => c.id === meta.table.titleColumnId && !c.deletedAt);

/** The target's title column when the reader may see the target table and that column; otherwise null. */
export function readableTitle(target: LinkTarget | undefined): PhysicalColumnDTO | null {
  if (!target?.access.actions.includes('view')) return null;
  const title = titleColumnOf(target.meta);
  return title && isVisible(target.access.columns, title.key) ? title : null;
}

/** The one title rule (FF7): the trimmed title, else the target's display id (an empty, whitespace-only or missing title). */
export function linkTitleOf(title: string | null, recordPrefix: string, rowNo: string | number): string {
  const t = title?.trim();
  return t ? t : displayId(recordPrefix, Number(rowNo));
}

/**
 * id → title of the given target rows under the reader's access to the TARGET table (its view scope; the title column only
 * if the reader may see it). A row outside the scope, or every row when the reader may not see the target, gets no entry.
 */
export async function targetTitles(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: Transaction<any>,
  target: LinkTarget | undefined,
  ids: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!target?.access.actions.includes('view') || ids.length === 0) return out;
  const title = readableTitle(target);
  if (!title && titleColumnOf(target.meta)) return out; // the title column is hidden for the reader: no title, no display id
  const scope = scopeWhere(target.access, 'view');
  const { rel, guard } = tableRef(target.meta);
  const titleExpr = title ? sql`${sql.ref(`r.${title.physicalName}`)}::text` : sql`null::text`;
  // a `hidden` state lock on the title column hides it on a row in that state: the row's status columns come along to decide it
  const statusKeys = target.actor && title ? hiddenReadKeys(target.meta, target.actor, target.access) : [];
  const statusCols = statusKeys.flatMap((k) => (target.meta.columnsByKey.get(k) ? [target.meta.columnsByKey.get(k)!.physicalName] : []));
  const statusSel = statusCols.length > 0 ? sql`, ${sql.join(statusCols.map((n) => sql`${sql.ref(`r.${n}`)} as ${sql.ref(n)}`))}` : sql``;
  const found = await sql<Record<string, unknown> & { id: string; row_no: string; title: string | null }>`
    select r.id, r.row_no, ${titleExpr} as title${statusSel} from ${rel} as r
    where r.id = any(${ids}::uuid[])${scope ? sql` and ${scope}` : sql``} and ${guard}`.execute(tx);
  const locked = target.actor && title ? await lockHiddenForRows(tx, target.meta, target.access, target.actor, found.rows) : new Map<string, Set<string>>();
  for (const f of found.rows) {
    if (title && locked.get(f.id)?.has(title.key)) continue; // the row's own state hides its title from this reader: no title, no display id
    out.set(f.id, linkTitleOf(f.title, target.meta.table.recordPrefix, f.row_no));
  }
  return out;
}

/** The ids among `ids` whose row is archived (the caller has already decided the rows are viewable: this only reads the flag). */
export async function archivedAmong(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: Transaction<any>,
  meta: TableMeta,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rel, guard } = tableRef(meta);
  const found = await sql<{ id: string }>`select r.id from ${rel} as r where r.id = any(${ids}::uuid[]) and r.archived_at is not null and ${guard}`.execute(tx);
  return new Set(found.rows.map((f) => f.id));
}

/**
 * (Task 8) The link titles (id → title) of one page: for each visible link column, ONE `select` over the page's
 * distinct target ids (`targetTitles`). A target the reader cannot view, a hidden title column or a target row outside the
 * scope gets no entry, which `toRowDTO` renders as `{id, title: null}`. `targets` maps a link column's `linkTableId` to the
 * target meta and the reader's access to it (same subject as the list: the actor, or the `viewAs` subject); resolved by the
 * caller before the page transaction opens (it needs no extra connection inside it).
 */
export async function hydrateLinkTitles(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: Transaction<any>,
  meta: TableMeta,
  rows: Record<string, unknown>[],
  access: ResolvedAccess,
  targets: Map<string, LinkTarget>,
): Promise<Map<string, string | null>> {
  return hydrateLinkColumns(tx, visibleColumns(meta, access).filter((c) => behaviourOf(c).facet.label === 'link'), rows, targets);
}

/** `hydrateLinkTitles` for an explicit list of link columns (the detail path has no source-table access to filter by). */
export async function hydrateLinkColumns(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: Transaction<any>,
  linkCols: PhysicalColumnDTO[],
  rows: Record<string, unknown>[],
  targets: Map<string, LinkTarget>,
): Promise<Map<string, string | null>> {
  const titles = new Map<string, string | null>();
  for (const col of linkCols) {
    if (!col.linkTableId) continue;
    const ids = [...new Set(rows.map((r) => r[col.physicalName]).filter((v): v is string => typeof v === 'string'))].filter((id) => !titles.has(linkTitleKey(col.linkTableId, id)));
    for (const [id, title] of await targetTitles(tx, targets.get(col.linkTableId), ids)) titles.set(linkTitleKey(col.linkTableId, id), title);
  }
  return titles;
}
