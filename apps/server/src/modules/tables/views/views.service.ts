import { Inject, Injectable } from '@nestjs/common';
import type { AccessLevel, ColumnLayout, FilterItem, SaveViewRequest, SortSpec, TableMeta, ViewDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../../common/access/row-access.port';
import { notFound, PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { isHidden } from '../../rows/query/access-scope';
import { assertSortable, MAX_SEARCH_CHARS, MIN_SEARCH_CHARS, readStoredSorts, storedSorts, validateClauses } from '../../rows/query/params';
import { withRole } from '../ddl/ddl-executor';
import { assertPermission } from '../permission';
import { TableCatalog } from '../table-catalog';
import { pruneStale } from './prune';
import { hiddenColumnError, predicateOf } from '../../rows/query/predicate-columns';
import { withPredicateColumns } from '../../rows/row-lock-hidden';
import { slugKey } from '../../config/export/export-views';

/** A `table_views` row as selected below (`group_by` is a jsonb string, read back as text). */
export interface ViewRow {
  id: string;
  table_id: string;
  name: string;
  scope: 'personal' | 'shared';
  owner_id: string | null;
  is_default: boolean;
  filters: FilterItem[] | null;
  sort: SortSpec | SortSpec[] | null; // the legacy object, or the array new writers store
  search: string | null;
  columns: ColumnLayout[] | null;
  group_by: string | null;
}

export const VIEW_COLUMNS = sql`id, table_id, name, scope, owner_id, is_default, filters, sort, search, columns, group_by #>> '{}' as group_by`;

/** The view as the reader sees it: stale references stripped against the reader's `access` (Task 13, Review Focus 4). */
export function toViewDTO(row: ViewRow, meta: TableMeta, access: { columns: Record<string, AccessLevel>; predicateColumns?: Record<string, AccessLevel> }): ViewDTO {
  const kept = pruneStale(meta, access, {
    filters: row.filters ?? [],
    sorts: readStoredSorts(row.sort),
    columns: row.columns ?? [],
    groupBy: row.group_by ?? null,
  });
  return {
    id: row.id,
    tableId: row.table_id,
    name: row.name,
    scope: row.scope,
    ownerId: row.owner_id,
    isDefault: row.is_default,
    filters: kept.filters,
    sort: kept.sorts[0] ?? null,
    sorts: kept.sorts,
    search: row.search ?? null,
    columns: kept.columns,
    groupBy: kept.groupBy,
  };
}

/** 02 §3 TablesModule, B: saved views (personal and shared). */
@Injectable()
export class ViewsService {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
  ) {}

  /** Shared views plus the caller's personal ones, pruned for the caller. Unviewable table → `not_found`. */
  async list(ctx: TenantContext, tableId: string): Promise<ViewDTO[]> {
    const plain = await this.#viewable(ctx, tableId);
    return this.db.withTenant(ctx, async (tx) => {
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      const access = await withPredicateColumns(tx, meta, plain, ctx.actor);
      const rows = (
        await sql<ViewRow>`
          select ${VIEW_COLUMNS} from public.table_views
          where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid
            and (scope = 'shared' or owner_id = ${ctx.actor.userId}::uuid)
          order by created_at, id`.execute(tx)
      ).rows;
      return rows.map((r) => toViewDTO(r, meta, access));
    });
  }

  /** `t:view`; shared needs `manage_modules`. `hidden_column` / `unknown_column` / `invalid_filter` on a bad clause. */
  async create(ctx: TenantContext, tableId: string, req: SaveViewRequest): Promise<ViewDTO> {
    const plain = await this.#viewable(ctx, tableId);
    return this.db.withTenant(ctx, async (tx) => {
      if (req.scope === 'shared') await assertPermission(tx, ctx.workspaceId, 'manage_modules');
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      const access = await withPredicateColumns(tx, meta, plain, ctx.actor);
      const owner = req.scope === 'personal' ? ctx.actor.userId : null;
      const v = this.#validated(meta, access, req);
      if (req.isDefault) await this.#clearDefault(tx, ctx, tableId, req.scope, owner);
      const row = (
        await sql<ViewRow>`
          insert into public.table_views (workspace_id, table_id, name, scope, owner_id, is_default, filters, sort, search, columns, group_by)
          values (${ctx.workspaceId}::uuid, ${tableId}::uuid, ${req.name}, ${req.scope}, ${owner}::uuid, ${req.isDefault === true},
                  ${json(v.filters)}::jsonb, ${json(storedSorts(v.sorts))}::jsonb, ${v.search}, ${json(v.columns)}::jsonb, ${json(v.groupBy)}::jsonb)
          returning ${VIEW_COLUMNS}`.execute(tx)
      ).rows[0]!;
      return toViewDTO(row, meta, access);
    });
  }

  /** Owner of a personal view (anyone else: `not_found`); `manage_modules` for a shared one. The scope is fixed. */
  async update(ctx: TenantContext, viewId: string, req: SaveViewRequest): Promise<ViewDTO> {
    const tableId = (await this.#find(ctx, viewId)).table_id;
    const plain = await this.#viewable(ctx, tableId);
    return this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#lock(tx, ctx, viewId);
      if (req.scope !== cur.scope)
        throw new PlatformError('validation_failed', 'A view cannot change scope', { issues: [{ path: ['scope'], message: 'scope is fixed' }] });
      if (cur.scope === 'shared') await assertPermission(tx, ctx.workspaceId, 'manage_modules');
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      const access = await withPredicateColumns(tx, meta, plain, ctx.actor);
      const v = this.#validated(meta, access, req);
      // isDefault omitted keeps the current flag; true clears the other default of the same scope; false clears it.
      const isDefault = req.isDefault ?? cur.is_default;
      if (isDefault) await this.#clearDefault(tx, ctx, tableId, cur.scope, cur.owner_id, viewId);
      const row = (
        await sql<ViewRow>`
          update public.table_views
          set name = ${req.name}, is_default = ${isDefault}, filters = ${json(v.filters)}::jsonb, sort = ${json(storedSorts(v.sorts))}::jsonb,
              search = ${v.search}, columns = ${json(v.columns)}::jsonb, group_by = ${json(v.groupBy)}::jsonb
          where workspace_id = ${ctx.workspaceId}::uuid and id = ${viewId}::uuid
          returning ${VIEW_COLUMNS}`.execute(tx)
      ).rows[0]!;
      return toViewDTO(row, meta, access);
    });
  }

  /** Same rights as `update`. `table_user_state.view_id` pointing at it is nulled by the FK (`on delete set null (view_id)`). */
  async remove(ctx: TenantContext, viewId: string): Promise<void> {
    await this.#viewable(ctx, (await this.#find(ctx, viewId)).table_id);
    await this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#lock(tx, ctx, viewId);
      if (cur.scope === 'shared') await assertPermission(tx, ctx.workspaceId, 'manage_modules');
      await sql`delete from public.table_views where workspace_id = ${ctx.workspaceId}::uuid and id = ${viewId}::uuid`.execute(tx);
    });
  }

  /**
   * Creates or updates the SHARED view `key` of a table inside the caller's transaction (config apply: the package's `views/<key>.yaml`), as `wb_app`
   * through `withRole` (so a `withDdl` transaction works). NO permission check (the caller holds `manage_workspace`). The clauses are checked against
   * the table with every column visible (an unknown column or a bad filter is refused with the save's own codes); the saved `search` of an existing
   * view is kept (a package never carries it). A legacy view saved without a key is found by the key the export gave it (its name's slug) and gets the
   * key. `isDefault: true` takes the table's shared default.
   */
  async upsertSharedInTx(
    tx: Transaction<DB>,
    ctx: TenantContext,
    tableId: string,
    key: string,
    v: { name: string; isDefault?: boolean; filters: FilterItem[]; sorts: SortSpec[]; columns: ColumnLayout[]; groupBy?: string | null },
  ): Promise<void> {
    await withRole(tx, 'wb_app', async () => {
      const ws = ctx.workspaceId;
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
      const all = { columns: Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, 'edit' as AccessLevel])) };
      const req: SaveViewRequest = { name: v.name, scope: 'shared', filters: v.filters, sorts: v.sorts, columns: v.columns, groupBy: v.groupBy ?? null, ...(v.isDefault ? { isDefault: true } : {}) } as SaveViewRequest;
      const checked = this.#validated(meta, all, req);
      const existing = await this.#sharedByKey(tx, ws, tableId, key);
      if (v.isDefault === true) await this.#clearDefault(tx, ctx, tableId, 'shared', null, existing?.id);
      if (existing) {
        await sql`
          update public.table_views
          set key = ${key}, name = ${v.name}, is_default = ${v.isDefault === true}, filters = ${json(checked.filters)}::jsonb, sort = ${json(storedSorts(checked.sorts))}::jsonb,
              columns = ${json(checked.columns)}::jsonb, group_by = ${json(checked.groupBy)}::jsonb, updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${existing.id}::uuid`.execute(tx);
      } else {
        await sql`
          insert into public.table_views (workspace_id, table_id, key, name, scope, owner_id, is_default, filters, sort, search, columns, group_by)
          values (${ws}::uuid, ${tableId}::uuid, ${key}, ${v.name}, 'shared', null, ${v.isDefault === true}, ${json(checked.filters)}::jsonb,
                  ${json(storedSorts(checked.sorts))}::jsonb, null, ${json(checked.columns)}::jsonb, ${json(checked.groupBy)}::jsonb)`.execute(tx);
      }
    });
  }

  /** Deletes the shared view `key` of a table (found as `upsertSharedInTx` finds it) inside the caller's transaction; no permission check; a missing view is a no-op. */
  async removeSharedInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string, key: string): Promise<void> {
    await withRole(tx, 'wb_app', async () => {
      const existing = await this.#sharedByKey(tx, ctx.workspaceId, tableId, key);
      if (existing) await sql`delete from public.table_views where workspace_id = ${ctx.workspaceId}::uuid and id = ${existing.id}::uuid`.execute(tx);
    });
  }

  async #sharedByKey(tx: Transaction<DB>, ws: string, tableId: string, key: string): Promise<{ id: string } | undefined> {
    const rows = (
      await sql<{ id: string; key: string | null; name: string }>`
        select id, key, name from public.table_views
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and scope = 'shared' and owner_id is null and (key = ${key} or key is null)
        order by name, id for update`.execute(tx)
    ).rows;
    return rows.find((r) => r.key === key) ?? rows.find((r) => r.key === null && slugKey(r.name) === key);
  }

  async #viewable(ctx: TenantContext, tableId: string) {
    const access = await this.access.effectiveAccess(ctx, tableId);
    if (!access.actions.includes('view')) throw notFound();
    return access;
  }

  /** The view if the caller can read it (shared, or their own personal one), else `not_found`. */
  async #find(ctx: TenantContext, viewId: string): Promise<ViewRow> {
    return this.db.withTenant(ctx, (tx) => this.#lock(tx, ctx, viewId, false));
  }

  async #lock(tx: Transaction<DB>, ctx: TenantContext, viewId: string, forUpdate = true): Promise<ViewRow> {
    const row = (
      await sql<ViewRow>`
        select ${VIEW_COLUMNS} from public.table_views
        where workspace_id = ${ctx.workspaceId}::uuid and id = ${viewId}::uuid
          and (scope = 'shared' or owner_id = ${ctx.actor.userId}::uuid)
        ${forUpdate ? sql`for update` : sql``}`.execute(tx)
    ).rows[0];
    if (!row) throw notFound();
    return row;
  }

  async #clearDefault(tx: Transaction<DB>, ctx: TenantContext, tableId: string, scope: string, owner: string | null, except?: string): Promise<void> {
    await sql`
      update public.table_views set is_default = false
      where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid and scope = ${scope}
        and owner_id is not distinct from ${owner}::uuid and is_default
        ${except ? sql`and id <> ${except}::uuid` : sql``}`.execute(tx);
  }

  /** Save-time validation against the SAVER's access: hidden_column / unknown_column / invalid_filter. */
  #validated(meta: TableMeta, access: { columns: Record<string, AccessLevel>; predicateColumns?: Record<string, AccessLevel> }, req: SaveViewRequest) {
    const predicates = predicateOf(access);
    validateClauses(meta, req.filters, predicates);
    const sorts = req.sorts ?? (req.sort ? [req.sort] : []);
    for (const s of sorts) assertSortable(meta, s, predicates);
    const groupBy = req.groupBy ?? null;
    if (groupBy !== null) assertGroupable(meta, groupBy, predicates);
    // The layout is cosmetic: entries for unknown or hidden columns are dropped rather than refused.
    const { columns } = pruneStale(meta, access, { filters: [], sorts: [], columns: req.columns, groupBy: null });
    return { filters: req.filters, sorts, search: normalizedSearch(req.search), columns, groupBy };
  }
}

/** unknown_column / hidden_column, and invalid_filter for a sensitive column (its cell is a vault token: grouping would show tokens). Any other type can be grouped by (a checkbox has no `is_empty` op). */
export function assertGroupable(meta: TableMeta, key: string, columns: Record<string, AccessLevel>): void {
  const column = meta.columnsByKey.get(key);
  if (!column || column.deletedAt) throw new PlatformError('unknown_column', `Unknown column: ${key}`, { column: key });
  if (isHidden(columns, key)) throw hiddenColumnError(columns, key);
  if (column.type === 'sensitive') throw new PlatformError('invalid_filter', `Cannot group by a sensitive column: ${key}`, { column: key });
}

/** The saved search obeys the `search` list parameter's rule (trimmed, blank = none, MIN..MAX chars), since it is applied as one. */
export function normalizedSearch(raw: string | null): string | null {
  const s = raw?.trim();
  if (!s) return null;
  const n = [...s].length;
  if (n < MIN_SEARCH_CHARS || n > MAX_SEARCH_CHARS) throw new PlatformError('invalid_filter', `Search must be ${MIN_SEARCH_CHARS}–${MAX_SEARCH_CHARS} characters`);
  return s;
}

export const json = (v: unknown): string | null => (v === null || v === undefined ? null : JSON.stringify(v));
