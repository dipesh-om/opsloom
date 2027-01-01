import { Inject, Injectable } from '@nestjs/common';
import { flattenClauses, isUuid, type AccessLevel, RELATED_LIMITS, type FilterItem, type RelatedGroup, type RelatedView, type RelatedViewDTO, type RelatedViewQuery, type RelatedViewResult, type RelatedViewsResult, type RelatedItem, type RelatedRowsQuery, type RelatedRowsResult, type ResolvedAccess, type RowDTO, type TableMeta } from '@wb/types';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { isHidden, isVisible } from '../../common/access/column-levels';
import { predicateSql } from '../../common/access/predicate';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { tableRef } from '../tables/ddl/physical';
import { GROUPABLE_TYPES } from '../tables/related-views';
import { TableCatalog, type PhysicalColumnDTO } from '../tables/table-catalog';
import { RUN_SUMMARY, type RunSummaryPort } from './ports';
import { linkTitleKey, toRowDTO } from './row-mapper';
import { compileFilters } from './query/filter-compiler';
import { validateClauses } from './query/params';
import { lockedAccess, lockHiddenForRows, hiddenReadKeys, withPredicateColumns } from './row-lock-hidden';
import { hiddenColumnError, predicateOf } from './query/predicate-columns';
import { maskReadKeys, masksForRows } from './row-masks';
import { hydrateLinkColumns, type LinkTarget } from './query/row-reader';
import { hydrateLinkTitlesForRows, rowSatisfiesPredicate } from './row-queries';

// CE-O6: the related records of one row, read as the acting user. Everything a row read decides applies per related table
// (the `view` grant, the row scope, hidden and masked columns); a table the reader cannot view is left out with no trace, and
// nothing here returns a count (a count of rows the reader may not see is a leak). Responses are per reader and never cached shared.

/** A `field_history` group is not offered for these (their stored value is a storage path, not something to list). */
const NO_HISTORY_TYPES = new Set(['file', 'photo_checklist', 'location']);
/** Groups of one kind listed without a `key`: a row has few link columns, but the list is bounded anyway. */
const GROUPS_MAX = 100;
const OUT_SUFFIX = ':out';
/** The system columns of every data table that `toRowDTO` reads. */
const SYSTEM_COLUMNS = ['id', 'row_no', 'version', 'created_at', 'created_by', 'updated_at', 'updated_by', 'archived_at'] as const;
/** The text a group is identified by: stable across sessions (a datetime in UTC with a `Z`, a date as ISO), the value's own text otherwise. */
function groupText(col: PhysicalColumnDTO): RawBuilder<string> {
  const v = sql.id(col.physicalName);
  if (col.type === 'datetime') return sql<string>`to_char(r.${v} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  if (col.type === 'date') return sql<string>`to_char(r.${v}, 'YYYY-MM-DD')`;
  return sql<string>`r.${v}::text`;
}

interface LinkColumnRow {
  id: string;
  table_id: string;
  key: string;
}

/** `effectiveAccess` memoised by table for one call: a listing that names the same table in many views looks it up once. */
function memoAccess(port: RowAccessPort): (ctx: TenantContext, tableId: string) => Promise<ResolvedAccess> {
  const seen = new Map<string, Promise<ResolvedAccess>>();
  return (ctx, tableId) => {
    let p = seen.get(tableId);
    if (!p) seen.set(tableId, (p = port.effectiveAccess(ctx, tableId)));
    return p;
  };
}

/** The place a related-record cursor resumes from: bound to the row and group it was issued for. */
function encodeCursor(sig: string, at: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify({ s: sig, ...at })).toString('base64url');
}
function decodeCursor(raw: string, sig: string): Record<string, unknown> {
  try {
    const o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (o !== null && typeof o === 'object' && o.s === sig) return o;
  } catch {
    /* falls through */
  }
  throw new PlatformError('invalid_cursor', 'Invalid cursor');
}

@Injectable()
export class RelatedRowsService {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
    @Inject(RUN_SUMMARY) private readonly runs: RunSummaryPort,
  ) {}

  /** `GET /v1/tables/:id/rows/:rowId/related`: `t:view` on this table and the row inside the reader's scope, else `not_found`. */
  async get(ctx: TenantContext, meta: TableMeta, rowId: string, q: RelatedRowsQuery, viewFilters?: readonly FilterItem[]): Promise<RelatedRowsResult> {
    if (!isUuid(rowId)) throw notFound();
    const history = q.history ?? 'latest';
    const limit = this.#limit(q.limit);
    if (history === 'all' && q.key === undefined) this.#bad('history', 'history=all needs a key');
    if (q.cursor !== undefined && (q.key === undefined || history !== 'all')) this.#bad('cursor', 'a cursor needs a key and history=all');
    if (q.kind !== 'link') for (const p of ['groupBy', 'groupValue', 'order', 'columns'] as const) if (q[p] !== undefined) this.#bad(p, `${p} is only for kind=link`);
    if (q.groupBy !== undefined) {
      if (q.key === undefined || q.key.endsWith(OUT_SUFFIX)) this.#bad('groupBy', 'groupBy needs the key of a link column pointing at this row');
      if (!isUuid(q.groupBy)) this.#bad('groupBy', 'groupBy must be a column id');
      if (history === 'all' && q.groupValue === undefined) this.#bad('groupValue', 'history=all with groupBy needs groupValue');
    }
    if (q.groupValue !== undefined && (q.groupBy === undefined || history !== 'all')) this.#bad('groupValue', 'groupValue needs groupBy and history=all');
    const columns = q.columns === undefined ? null : this.#columnIds(q.columns);

    return this.db.withTenant(ctx, async (tx) => {
      const access = await this.rowAccess.effectiveAccess(ctx, meta.table.id);
      if (!access.actions.includes('view')) throw notFound();
      const { rel, guard } = tableRef(meta);
      const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx)).rows[0];
      if (!rec || !(await rowSatisfiesPredicate(tx, meta, access.rowPredicate.view ?? null, rowId))) throw notFound();
      const resolved = new Map<string, Promise<ResolvedAccess>>([[meta.table.id, Promise.resolve(access)]]);
      const accessOf = (wsCtx: TenantContext, tableId: string): Promise<ResolvedAccess> => {
        let p = resolved.get(tableId);
        if (!p) resolved.set(tableId, (p = this.rowAccess.effectiveAccess(wsCtx, tableId)));
        return p;
      };
      const scope: Scope = { ctx, tx, meta, access, rowId, rec, history, limit, key: q.key, cursor: q.cursor, accessOf, truncated: { on: false }, order: q.order ?? 'row_no', groupBy: q.groupBy, groupValue: q.groupValue, columns, filters: viewFilters ?? [] };
      const groups = q.kind === 'link' ? await this.#links(scope) : q.kind === 'step' ? await this.#steps(scope) : await this.#fieldHistory(scope);
      return scope.truncated.on ? { groups, truncated: true } : { groups };
    });
  }

  #bad(path: string, message: string): never {
    throw new PlatformError('validation_failed', message, { issues: [{ path: [path], message }] });
  }

  #columnIds(raw: string): Set<string> {
    const ids = raw.split(',').map((x) => x.trim()).filter((x) => x !== '');
    if (ids.length === 0 || ids.length > RELATED_LIMITS.columnsMax) this.#bad('columns', `columns takes 1–${RELATED_LIMITS.columnsMax} column ids`);
    return new Set(ids);
  }

  #limit(raw: string | undefined): number {
    if (raw === undefined) return RELATED_LIMITS.pageDefault;
    const n = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : NaN;
    if (!(n >= 1 && n <= RELATED_LIMITS.pageMax)) this.#bad('limit', `limit must be 1–${RELATED_LIMITS.pageMax}`);
    return n;
  }

  // ---- configured views (settings.relatedViews) -----------------------------------------------------------------------

  /**
   * `GET /v1/tables/:id/related-views`: the table's configured views the reader can use. A view is absent (no trace) when its
   * source table is not viewable by the reader, its link column or grouping column is hidden or masked, or one of them is gone (a view left stale by a column delete just disappears); its
   * `columns` lists only those the reader can read. Presentation only: the rows come from the related read, per reader.
   */
  async listViews(ctx: TenantContext, meta: TableMeta): Promise<RelatedViewsResult> {
    return this.db.withTenant(ctx, async (tx) => {
      const access = await this.rowAccess.effectiveAccess(ctx, meta.table.id);
      if (!access.actions.includes('view')) throw notFound();
      const out: RelatedViewDTO[] = [];
      // one lookup per table however many views name it
      const accessOf = memoAccess(this.rowAccess);
      for (const v of meta.table.settings.relatedViews ?? []) {
        const dto = await this.#readableView(ctx, tx, meta, v, accessOf);
        if (dto) out.push(dto);
      }
      return { views: out };
    });
  }

  /**
   * `GET /v1/tables/:id/rows/:rowId/related-views/:key`: the configured view read as the acting user, through the related read
   * (same access, same answer shape plus the view). The config fixes source, grouping, order and columns; the query only pages.
   * An unknown or unreadable view is `404`, and so is one whose link or grouping column was deleted since it was saved.
   */
  async resolveView(ctx: TenantContext, meta: TableMeta, rowId: string, key: string, q: RelatedViewQuery): Promise<RelatedViewResult> {
    const v = (meta.table.settings.relatedViews ?? []).find((x) => x.key === key);
    if (!v) throw notFound();
    const dto = await this.db.withTenant(ctx, (tx) => this.#readableView(ctx, tx, meta, v, memoAccess(this.rowAccess)));
    if (!dto) throw notFound();
    if (v.source.kind === 'step') {
      const stepQuery: RelatedRowsQuery = {
        kind: 'step',
        key: v.source.statusColumnId,
        history: q.history ?? 'latest',
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
        ...(q.limit !== undefined ? { limit: q.limit } : {}),
      };
      if (q.groupValue !== undefined) this.#bad('groupValue', 'groupValue is only for a link view with groupBy');
      return { ...(await this.get(ctx, meta, rowId, stepQuery)), view: dto };
    }
    const query: RelatedRowsQuery = {
      kind: 'link',
      key: v.source.linkColumnId,
      order: v.source.order ?? 'row_no',
      ...(v.source.groupBy !== undefined ? { groupBy: v.source.groupBy } : {}),
      ...(dto.columns.length > 0 ? { columns: dto.columns.join(',') } : {}),
      ...(q.history !== undefined ? { history: q.history } : {}),
      ...(q.groupValue !== undefined ? { groupValue: q.groupValue } : {}),
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
    };
    const result = await this.get(ctx, meta, rowId, query, v.filters);
    return { ...result, view: dto };
  }

  /**
   * A view's filter selects rows by the values of its columns, so the reader must be able to read each of them (not hidden, not
   * masked) and the filter must still fit the table (a column deleted or retyped since it was saved): else the view is absent.
   */
  #filtersReadable(other: TableMeta, access: ResolvedAccess & { predicateColumns?: Record<string, AccessLevel> }, filters: readonly FilterItem[]): boolean {
    const predicates = predicateOf(access); // SLH-E2: a column some state hides is no filter for a member either
    for (const { clause } of flattenClauses(filters)) {
      const c = other.columnsByKey.get(clause.column);
      if (!c || c.deletedAt !== null || c.isSystem || !isVisible(predicates, c.key) || Object.hasOwn(access.maskedColumns ?? {}, c.key)) return false;
    }
    try {
      validateClauses(other, filters, predicates);
    } catch {
      return false;
    }
    return true;
  }

  async #readableView(ctx: TenantContext, tx: Transaction<DB>, meta: TableMeta, v: RelatedView, accessOf: (ctx: TenantContext, tableId: string) => Promise<ResolvedAccess>): Promise<RelatedViewDTO | null> {
    const ws = meta.table.workspaceId;
    if (v.source.kind === 'step') {
      // the states are the status column's values: a column the reader cannot read (hidden or masked), or one gone, hides the view
      const own = await accessOf({ ...ctx, workspaceId: ws }, meta.table.id);
      const sid = v.source.statusColumnId;
      const col = [...meta.columnsByKey.values()].find((c) => c.id === sid && c.deletedAt === null && !c.isSystem);
      if (!col || !meta.table.workflows.some((w) => w.statusColumnId === sid)) return null;
      if (!own.actions.includes('view') || !isVisible(own.columns, col.key) || Object.hasOwn(own.maskedColumns ?? {}, col.key)) return null;
      return { key: v.key, kind: 'step', label: v.label, placements: v.placements, columns: [], groupBy: null, order: 'row_no' };
    }
    const link = (
      await sql<LinkColumnRow>`
        select id, table_id, key from public.data_columns
         where workspace_id = ${ws}::uuid and id = ${v.source.linkColumnId}::uuid and type = 'link' and link_table_id = ${meta.table.id}::uuid and deleted_at is null`.execute(tx)
    ).rows[0];
    if (!link) return null;
    let other: TableMeta;
    try {
      other = await this.catalog.load(tx, link.table_id, { workspaceId: ws });
    } catch {
      return null;
    }
    const plain = await accessOf({ ...ctx, workspaceId: ws }, link.table_id);
    if (!plain.actions.includes('view') || isHidden(plain.columns, link.key)) return null;
    const access = await withPredicateColumns(tx, other, plain, ctx.actor);
    const live = (id: string) => [...other.columnsByKey.values()].find((c) => c.id === id && c.deletedAt === null && !c.isSystem);
    const readable = (id: string) => {
      const c = live(id);
      return c !== undefined && isVisible(predicateOf(access), c.key) && !Object.hasOwn(access.maskedColumns ?? {}, c.key);
    };
    if (v.source.groupBy !== undefined && !readable(v.source.groupBy)) return null;
    if (v.filters && !this.#filtersReadable(other, access, v.filters)) return null;
    return {
      key: v.key,
      kind: 'link',
      label: v.label,
      placements: v.placements,
      // a masked column is listed: the read renders it masked, which is the reader's own view of it
      columns: (v.columns ?? []).filter((id) => {
        const c = live(id);
        return c !== undefined && (isVisible(access.columns, c.key) || Object.hasOwn(access.maskedColumns ?? {}, c.key));
      }),
      groupBy: v.source.groupBy ?? null,
      order: v.source.order ?? 'row_no',
    };
  }

  // ---- link ----------------------------------------------------------------------------------------------------------

  /**
   * One group per link column that points at this row from another table (key = the column id) and one per link column of this
   * row (key = `<column id>:out`, a single record). A group exists only for a related table the reader may `view` and a link
   * column that is not hidden from them.
   */
  async #links(s: Scope): Promise<RelatedGroup[]> {
    const wanted = s.key;
    const groups: RelatedGroup[] = [];
    const incoming = (
      await sql<LinkColumnRow>`
        select id, table_id, key from public.data_columns
         where workspace_id = ${s.meta.table.workspaceId}::uuid and type = 'link' and link_table_id = ${s.meta.table.id}::uuid and deleted_at is null
           ${wanted !== undefined && !wanted.endsWith(OUT_SUFFIX) ? sql`and id::text = ${wanted}` : wanted !== undefined ? sql`and false` : sql``}
         order by table_id, position limit ${sql.lit(GROUPS_MAX)}`.execute(s.tx)
    ).rows;
    for (const c of incoming) {
      groups.push(...(await this.#incoming(s, c)));
    }
    for (const col of s.meta.columnsByKey.values()) {
      if (col.type !== 'link' || col.deletedAt !== null || !col.linkTableId) continue;
      if (wanted !== undefined && wanted !== `${col.id}${OUT_SUFFIX}`) continue;
      const g = await this.#outgoing(s, col.id, col.key, col.physicalName, col.label, col.linkTableId);
      if (g) groups.push(g);
    }
    return groups;
  }

  async #incoming(s: Scope, c: LinkColumnRow): Promise<RelatedGroup[]> {
    const wsCtx = { ...s.ctx, workspaceId: s.meta.table.workspaceId };
    let other: TableMeta;
    try {
      other = await this.catalog.load(s.tx, c.table_id, { workspaceId: s.meta.table.workspaceId });
    } catch {
      return []; // gone since the column list was read
    }
    const linkCol = other.columnsByKey.get(c.key);
    if (!linkCol || linkCol.type !== 'link' || linkCol.deletedAt !== null) return [];
    const plain = await s.accessOf(wsCtx, c.table_id);
    // which rows point here is the link column's own data: hidden for the reader, the group does not exist
    if (!plain.actions.includes('view') || isHidden(plain.columns, linkCol.key)) return [];
    const access = await withPredicateColumns(s.tx, other, plain, s.ctx.actor);
    // the grouping column is read like any other: one the reader cannot read (hidden or masked) gives no groups at all
    let groupCol: PhysicalColumnDTO | null = null;
    if (s.groupBy !== undefined) {
      groupCol = [...other.columnsByKey.values()].find((x) => x.id === s.groupBy && x.deletedAt === null && !x.isSystem) ?? null;
      if (!groupCol) this.#bad('groupBy', 'groupBy is not a column of the related table');
      // readability first: an unreadable column answers the same whatever its type, so the type class is not an oracle
      if (!isVisible(access.columns, groupCol.key) || Object.hasOwn(access.maskedColumns ?? {}, groupCol.key)) return [];
      // SLH-E2: grouping is a predicate: group labels and counts would reveal a value some state hides (422, like filter and sort)
      if (isHidden(predicateOf(access), groupCol.key)) throw hiddenColumnError(predicateOf(access), groupCol.key);
      if (!GROUPABLE_TYPES.has(groupCol.type)) this.#bad('groupBy', 'groupBy is not a column of the related table that can group');
    }
    if (s.filters.length > 0 && !this.#filtersReadable(other, access, s.filters)) return [];
    const grouped = groupCol !== null;
    const sig = `${s.rowId}|link|${c.id}${s.order !== 'row_no' ? `|${s.order}` : ''}${groupCol ? `|${groupCol.id}|${s.groupValue ?? ''}` : ''}`;
    const at = s.history === 'all' && s.cursor !== undefined ? decodeCursor(s.cursor, sig) : null;
    const byCreated = s.order === 'created_at';
    if (at) {
      const okPos = byCreated ? typeof at.c === 'string' && !Number.isNaN(Date.parse(at.c)) : typeof at.n === 'number';
      if (!okPos || typeof at.i !== 'string' || !isUuid(at.i)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
    }
    const { rel, guard } = tableRef(other);
    const pred = access.rowPredicate.view ?? null;
    const gExpr = groupCol ? sql`coalesce(${groupText(groupCol)}, '')` : sql`''`;
    const cols = this.#selectList(s, other, access, linkCol, groupCol);
    const ord = byCreated ? sql`r.created_at` : sql`r.row_no`;
    const ordText = byCreated ? sql`r.created_at::text` : sql`r.row_no::text`;
    const where = sql`${guard} and r.${sql.id(linkCol.physicalName)} = ${s.rowId}::uuid and r.archived_at is null ${pred ? sql`and (${predicateSql(pred)})` : sql``} ${s.filters.length > 0 ? sql`and ${compileFilters(other, s.filters, { tz: 'UTC', now: new Date() })}` : sql``}`;
    const dtoOf = (r: RowDTO): RelatedItem => ({ type: 'row', tableId: c.table_id, row: r });
    const base = { kind: 'link' as const, key: c.id, label: `${other.table.name} · ${linkCol.label}` };

    if (groupCol && s.history !== 'all') {
      // the newest record of every value, groups ordered by their typed value (numbers as numbers, the no-value group first). A value
      // longer than the paging cap could be listed but never paged, so it is left out and reported as `truncated`
      const sortKey = sql`r.${sql.id(groupCol.physicalName)}`;
      const recs = (
        await sql<Record<string, unknown>>`
          select * from (
            select distinct on (${gExpr}) ${cols}, ${gExpr} as _g, ${sortKey} as _s from ${rel} as r
             where ${where} and length(${gExpr}) <= ${sql.lit(RELATED_LIMITS.groupValueMax)}
             order by ${gExpr}, ${ord} desc, r.id desc) x
           order by _s nulls first, _g limit ${sql.lit(RELATED_LIMITS.groupsMax + 1)}`.execute(s.tx)
      ).rows;
      if (recs.length > RELATED_LIMITS.groupsMax) s.truncated.on = true;
      else if (['text', 'email', 'phone'].includes(groupCol.type)) {
        const long = await sql<{ x: number }>`select 1 as x from ${rel} as r where ${where} and length(${gExpr}) > ${sql.lit(RELATED_LIMITS.groupValueMax)} limit 1`.execute(s.tx);
        if (long.rows.length > 0) s.truncated.on = true;
      }
      const shown = recs.slice(0, RELATED_LIMITS.groupsMax);
      const dtos = await this.#dtos(s, wsCtx, other, access, shown, true);
      return dtos.map((d, i) => ({ group: { ...base, value: String(shown[i]!._g) }, latest: dtoOf(d) }));
    }

    const take = s.history === 'all' ? (at ? s.limit : s.limit + 1) : 1;
    const recs = (
      await sql<Record<string, unknown>>`
        select ${cols}, ${ordText} as _ord from ${rel} as r
         where ${where} ${grouped ? sql`and ${gExpr} = ${s.groupValue ?? ''}` : sql``}
           ${at ? (byCreated ? sql`and (r.created_at, r.id) < (${at.c as string}::timestamptz, ${at.i as string}::uuid)` : sql`and (r.row_no, r.id) < (${at.n as number}, ${at.i as string}::uuid)`) : sql``}
         order by ${ord} desc, r.id desc limit ${sql.lit(take + 1)}`.execute(s.tx)
    ).rows;
    const dtos = await this.#dtos(s, wsCtx, other, access, recs.slice(0, take), true);
    const group = grouped ? { ...base, value: s.groupValue ?? '' } : base;
    if (s.history !== 'all') return [{ group, latest: dtos[0] ? dtoOf(dtos[0]) : null }];
    if (grouped && recs.length === 0) return [];
    const more = recs.length > take;
    const rest = at ? dtos : dtos.slice(1);
    const page = rest.slice(0, s.limit);
    // the cursor resumes after the last record this page returned
    const lastShown = recs[(at ? 0 : 1) + page.length - 1];
    return [
      {
        group,
        latest: at ? null : dtos[0] ? dtoOf(dtos[0]) : null,
        history: page.map(dtoOf),
        nextCursor: more && lastShown ? encodeCursor(sig, byCreated ? { c: String(lastShown._ord), i: String(lastShown.id) } : { n: Number(lastShown.row_no), i: String(lastShown.id) }) : null,
      },
    ];
  }

  /**
   * What a related row is read with. All columns, or with `columns=` only those (plus the system columns, the grouping and link
   * columns, and what a masked read needs: `maskReadKeys`), so a wide row with photos is not fetched to show two cells.
   */
  #selectList(s: Scope, other: TableMeta, access: ResolvedAccess, linkCol: PhysicalColumnDTO, groupCol: PhysicalColumnDTO | null): RawBuilder<unknown> {
    if (!s.columns) return sql`r.*`;
    const phys = new Set<string>(SYSTEM_COLUMNS);
    for (const c of other.columnsByKey.values()) if (c.deletedAt === null && !c.isSystem && s.columns.has(c.id)) phys.add(c.physicalName);
    phys.add(linkCol.physicalName);
    if (groupCol) phys.add(groupCol.physicalName);
    for (const k of [...maskReadKeys(other, access), ...hiddenReadKeys(other, s.ctx.actor, access)]) {
      const c = other.columnsByKey.get(k);
      if (c) phys.add(c.physicalName);
    }
    return sql.join([...phys].map((n) => sql`r.${sql.id(n)}`));
  }

  async #outgoing(s: Scope, colId: string, colKey: string, physical: string, label: string, targetId: string): Promise<RelatedGroup | null> {
    if (!isVisible(s.access.columns, colKey)) return null;
    // a link column this row's state hides is no way to learn which row it points at
    if ((await lockHiddenForRows(s.tx, s.meta, s.access, s.ctx.actor, [s.rec])).get(String(s.rec.id))?.has(colKey)) return null;
    const wsCtx = { ...s.ctx, workspaceId: s.meta.table.workspaceId };
    const targetRowId = s.rec[physical];
    let target: TableMeta;
    try {
      target = await this.catalog.load(s.tx, targetId, { workspaceId: s.meta.table.workspaceId });
    } catch {
      return null;
    }
    const access = await s.accessOf(wsCtx, targetId);
    if (!access.actions.includes('view')) return null;
    const group = { kind: 'link' as const, key: `${colId}${OUT_SUFFIX}`, label: `${target.table.name} · ${label}` };
    if (typeof targetRowId !== 'string' || !isUuid(targetRowId)) return { group, latest: null, ...(s.history === 'all' ? { history: [], nextCursor: null } : {}) };
    const { rel, guard } = tableRef(target);
    const pred = access.rowPredicate.view ?? null;
    const recs = (
      await sql<Record<string, unknown>>`select * from ${rel} as r where ${guard} and id = ${targetRowId}::uuid and archived_at is null ${pred ? sql`and (${predicateSql(pred)})` : sql``}`.execute(s.tx)
    ).rows;
    const dto = (await this.#dtos(s, wsCtx, target, access, recs))[0];
    return { group, latest: dto ? { type: 'row', tableId: targetId, row: dto } : null, ...(s.history === 'all' ? { history: [], nextCursor: null } : {}) };
  }

  /** Rows as the reader sees them in their own table: hidden columns absent, masked ones rendered masked, link titles by the reader's access. */
  async #dtos(s: Scope, wsCtx: TenantContext, meta: TableMeta, access: ResolvedAccess, recs: Record<string, unknown>[], project = false): Promise<RowDTO[]> {
    if (recs.length === 0) return [];
    const titles = await hydrateLinkTitlesForRows(s.tx, this.catalog, meta, recs, (tableId) => s.accessOf(wsCtx, tableId), s.ctx.actor);
    const masks = await masksForRows(s.tx, meta, access, recs);
    const locked = await lockHiddenForRows(s.tx, meta, access, s.ctx.actor, recs);
    const dtos = recs.map((r) => toRowDTO(meta, r, lockedAccess(access, locked.get(String(r.id))), titles, masks.get(String(r.id))));
    if (!project || !s.columns) return dtos;
    // `columns=`: a projection of what the reader may see, never a way to see more (a hidden id simply is not there)
    const keep = new Set([...meta.columnsByKey.values()].filter((c) => s.columns!.has(c.id)).map((c) => c.key));
    return dtos.map((d) => ({
      ...d,
      values: Object.fromEntries(Object.entries(d.values).filter(([k]) => keep.has(k))),
      ...(d.masked ? { masked: d.masked.filter((k) => keep.has(k)) } : {}),
    }));
  }

  // ---- step ----------------------------------------------------------------------------------------------------------

  /**
   * One group per workflow binding of this table (key = the status column id): the newest run of this row the reader may read
   * (`RunSummaryPort`, which applies the rule of the runs endpoints), or `null` when there is none. A binding whose status column
   * the reader cannot see (hidden or deleted) has no group. No run table is read here, and a run carries its state ref only.
   */
  /**
   * `kind=step`, `history=all` (needs the status column's id as `key`): `latest` is the newest readable run (first page only), `history`
   * the state path of the row's runs for that column, newest first (the port's keyset cursor), refs and time only. A status column
   * the reader cannot read, hidden or masked, gives no group: the states are that column's values.
   */
  async #stepHistory(s: Scope, col: PhysicalColumnDTO): Promise<RelatedGroup[]> {
    if (Object.hasOwn(s.access.maskedColumns ?? {}, col.key)) return [];
    const wsCtx = { ...s.ctx, workspaceId: s.meta.table.workspaceId };
    const page = await this.runs.history(wsCtx, s.meta.table.id, s.rowId, col.id, { limit: s.limit, ...(s.cursor !== undefined ? { cursor: s.cursor } : {}) });
    let latest: RelatedItem | null = null;
    if (s.cursor === undefined) {
      const r = ((await this.runs.latestByRows(wsCtx, s.meta.table.id, [s.rowId]))[s.rowId] ?? {})[col.id]?.[0];
      if (r) latest = { type: 'run', run: { id: r.id, runNo: r.runNo, workflowId: r.workflowId, workflowName: r.workflowName, status: r.status, state: r.state, startedAt: r.startedAt, updatedAt: r.updatedAt } };
    }
    const history: RelatedItem[] = page.items.map((e) => ({ type: 'step', runId: e.runId, runNo: e.runNo, kind: e.kind, fromState: e.fromState, toState: e.toState, transitionKey: e.transitionKey, actorKind: e.actorKind, actorId: e.actorId, at: e.at }));
    return [{ group: { kind: 'step', key: col.id, label: col.label }, latest, history, nextCursor: page.nextCursor }];
  }

  async #steps(s: Scope): Promise<RelatedGroup[]> {
    const cols = [...s.meta.columnsByKey.values()].filter((c) => c.deletedAt === null && isVisible(s.access.columns, c.key));
    const bound = s.meta.table.workflows.flatMap((w) => {
      const col = cols.find((c) => c.id === w.statusColumnId);
      return col && (s.key === undefined || s.key === col.id) ? [col] : [];
    });
    if (bound.length === 0) return [];
    if (s.history === 'all') return this.#stepHistory(s, bound[0]!);
    const byCol = (await this.runs.latestByRows({ ...s.ctx, workspaceId: s.meta.table.workspaceId }, s.meta.table.id, [s.rowId]))[s.rowId] ?? {};
    return [...new Map(bound.map((c) => [c.id, c])).values()].map((c) => {
      const r = byCol[c.id]?.[0];
      const latest: RelatedItem | null = r
        ? { type: 'run', run: { id: r.id, runNo: r.runNo, workflowId: r.workflowId, workflowName: r.workflowName, status: r.status, state: r.state, startedAt: r.startedAt, updatedAt: r.updatedAt } }
        : null;
      return { group: { kind: 'step' as const, key: c.id, label: c.label }, latest };
    });
  }

  /** Titles of the target rows named by the old and new values of a link column's changes, by the reader's access to the target; null for any other column. */
  async #linkTitles(s: Scope, col: PhysicalColumnDTO, rows: ChangeRow[]): Promise<Map<string, string | null> | null> {
    if (col.type !== 'link' || !col.linkTableId) return null;
    const wsCtx = { ...s.ctx, workspaceId: s.meta.table.workspaceId };
    const targets = new Map<string, LinkTarget>();
    try {
      targets.set(col.linkTableId, { meta: await this.catalog.load(s.tx, col.linkTableId, { workspaceId: s.meta.table.workspaceId }), access: await s.accessOf(wsCtx, col.linkTableId), actor: s.ctx.actor });
    } catch {
      return new Map(); // a target that is gone: every title is null
    }
    const recs = rows.flatMap((r) => [r.old_value, r.new_value]).filter(isUuidValue).map((v) => ({ [col.physicalName]: v }));
    return hydrateLinkColumns(s.tx, [col], recs, targets);
  }

  // ---- field history -------------------------------------------------------------------------------------------------

  /**
   * One group per column of this row that has recorded changes (key = the column id): the latest change, and with `history=all`
   * the older ones. A column the reader cannot read (hidden or masked), a system column and a file column have no group.
   */
  async #fieldHistory(s: Scope): Promise<RelatedGroup[]> {
    // a column the row's own state hides from this reader has no history for them either (old and new values are both the hidden value)
    const stateHidden = (await lockHiddenForRows(s.tx, s.meta, s.access, s.ctx.actor, [s.rec])).get(String(s.rec.id)) ?? new Set<string>();
    const cols = [...s.meta.columnsByKey.values()].filter(
      (c) => !c.isSystem && c.deletedAt === null && !NO_HISTORY_TYPES.has(c.type) && isVisible(s.access.columns, c.key) && !stateHidden.has(c.key) && (s.key === undefined || c.id === s.key),
    );
    if (cols.length === 0) return [];
    // History names a column by key, and a key is unique only among live columns: a column deleted and recreated under the same key
    // (maybe readable now, once hidden) is a new column, so only entries from its creation on are its own (an imported entry is dated in the old system: its batch's time is when it was written)
    const base = sql`from public.row_history h cross join lateral jsonb_array_elements(h.changes) e
      where h.workspace_id = ${s.meta.table.workspaceId}::uuid and h.table_id = ${s.meta.table.id}::uuid and h.row_id = ${s.rowId}::uuid
        and coalesce((select mb.created_at from public.migration_batches mb where mb.workspace_id = h.workspace_id and mb.id = h.migration_batch_id), h.created_at)
              >= (select dc.created_at from public.data_columns dc
                              where dc.workspace_id = h.workspace_id and dc.table_id = h.table_id and dc.key = e ->> 'column' and dc.deleted_at is null)`;
    // A link column stores the target row id: the title shown beside it is the reader's own (target view grant, row scope, title column)
    let titles: Map<string, string | null> | null = null;
    const titleOf = (c: PhysicalColumnDTO, v: unknown): string | null => (typeof v === 'string' ? (titles?.get(linkTitleKey(c.linkTableId, v)) ?? null) : null);
    const item = (r: ChangeRow, c: PhysicalColumnDTO): RelatedItem => ({
      type: 'change',
      at: new Date(r.at).toISOString(),
      origin: r.origin,
      actorId: r.actor_id,
      from: r.old_value,
      to: r.new_value,
      ...(titles ? { fromTitle: titleOf(c, r.old_value), toTitle: titleOf(c, r.new_value) } : {}),
    });
    const fields = sql`h.id, h.created_at::text as at, h.origin, h.actor_id, e -> 'old' as old_value, e -> 'new' as new_value, e ->> 'column' as col`;

    if (s.key === undefined) {
      const rows = (
        await sql<ChangeRow>`
          select distinct on (e ->> 'column') ${fields} ${base} and (e ->> 'column') in (${sql.join(cols.slice(0, GROUPS_MAX).map((c) => c.key))})
           order by e ->> 'column', h.created_at desc, h.id desc`.execute(s.tx)
      ).rows;
      const byKey = new Map(rows.map((r) => [r.col, r]));
      const out: RelatedGroup[] = [];
      for (const c of cols) {
        const r = byKey.get(c.key);
        if (!r) continue;
        titles = await this.#linkTitles(s, c, [r]);
        out.push({ group: { kind: 'field_history' as const, key: c.id, label: c.label }, latest: item(r, c) });
      }
      return out;
    }

    const col = cols[0]!;
    const sig = `${s.rowId}|field_history|${col.id}`;
    const at = s.history === 'all' && s.cursor !== undefined ? decodeCursor(s.cursor, sig) : null;
    if (at && (typeof at.c !== 'string' || typeof at.i !== 'string' || !isUuid(at.i) || Number.isNaN(Date.parse(at.c)))) throw new PlatformError('invalid_cursor', 'Invalid cursor');
    const take = s.history === 'all' ? (at ? s.limit : s.limit + 1) : 1;
    const rows = (
      await sql<ChangeRow>`
        select ${fields} ${base} and e ->> 'column' = ${col.key}
          ${at ? sql`and (h.created_at, h.id) < (${at.c as string}::timestamptz, ${at.i as string}::uuid)` : sql``}
         order by h.created_at desc, h.id desc limit ${sql.lit(take + 1)}`.execute(s.tx)
    ).rows;
    titles = await this.#linkTitles(s, col, rows);
    const group = { kind: 'field_history' as const, key: col.id, label: col.label };
    if (s.history !== 'all') return [{ group, latest: rows[0] ? item(rows[0], col) : null }];
    const more = rows.length > take;
    const shown = rows.slice(0, take);
    const rest = at ? shown : shown.slice(1);
    const page = rest.slice(0, s.limit);
    const lastShown = page[page.length - 1] ?? (at ? undefined : shown[0]);
    return [
      {
        group,
        latest: at ? null : shown[0] ? item(shown[0], col) : null,
        history: page.map((r) => item(r, col)),
        nextCursor: more && lastShown ? encodeCursor(sig, { c: lastShown.at, i: lastShown.id }) : null,
      },
    ];
  }
}

const isUuidValue = (v: unknown): v is string => typeof v === 'string' && isUuid(v);

interface ChangeRow {
  id: string;
  at: string;
  origin: string;
  actor_id: string | null;
  old_value: unknown;
  new_value: unknown;
  col: string;
}

interface Scope {
  /** A configured view's filter (settings.relatedViews[].filters), ANDed into the link read; empty for the plain related read. */
  filters: readonly FilterItem[];
  ctx: TenantContext;
  tx: Transaction<DB>;
  meta: TableMeta;
  access: ResolvedAccess;
  rowId: string;
  rec: Record<string, unknown>;
  history: 'latest' | 'all';
  limit: number;
  key: string | undefined;
  cursor: string | undefined;
  /** The reader's access on a table, resolved once per request (a table linked by many groups is resolved once). */
  accessOf: (wsCtx: TenantContext, tableId: string) => Promise<ResolvedAccess>;
  /** Set when a `groupBy` listing left groups out (see `RelatedRowsResult.truncated`). */
  truncated: { on: boolean };
  order: 'row_no' | 'created_at';
  groupBy: string | undefined;
  groupValue: string | undefined;
  /** `columns=`: the column ids a link row is cut down to (null: all the reader may see). */
  columns: Set<string> | null;
}
