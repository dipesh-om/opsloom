import { Inject, Injectable } from '@nestjs/common';
import { type ColumnLayout, type FilterItem, isUuid, type PutUserTableStateRequest, type SortSpec, type UserTableState } from '@wb/types';
import { sql } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../../common/access/row-access.port';
import { notFound } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { assertSortable, readStoredSorts, storedSorts, validateClauses } from '../../rows/query/params';
import { TableCatalog } from '../table-catalog';
import { pruneStale } from './prune';
import { predicateOf } from '../../rows/query/predicate-columns';
import { withPredicateColumns } from '../../rows/row-lock-hidden';
import { assertGroupable, json, normalizedSearch } from './views.service';

interface StateRow {
  table_id: string;
  user_id: string;
  filters: FilterItem[] | null;
  sort: SortSpec | SortSpec[] | null; // the legacy object, or the array new writers store
  search: string | null;
  columns: ColumnLayout[] | null;
  group_by: string | null;
  view_id: string | null;
  updated_at: Date | string;
}

const STATE_COLUMNS = sql`table_id, user_id, filters, sort, search, columns, group_by #>> '{}' as group_by, view_id, updated_at`;

/** 02 §3 TablesModule, B: the caller's own last table state (filters, sort, search, layout, active view). */
@Injectable()
export class UserStateService {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
  ) {}

  /** The caller's state pruned against the caller's access, or null before the first save. */
  async get(ctx: TenantContext, tableId: string): Promise<UserTableState | null> {
    const plain = await this.#viewable(ctx, tableId);
    return this.db.withTenant(ctx, async (tx) => {
      const row = (
        await sql<StateRow>`
          select ${STATE_COLUMNS} from public.table_user_state
          where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${ctx.actor.userId}::uuid and table_id = ${tableId}::uuid`.execute(tx)
      ).rows[0];
      if (!row) return null;
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      const access = await withPredicateColumns(tx, meta, plain, ctx.actor);
      return toState(row, pruneStale(meta, access, { filters: row.filters ?? [], sorts: readStoredSorts(row.sort), columns: row.columns ?? [], groupBy: row.group_by ?? null }), row);
    });
  }

  /** Upsert on (workspace, caller, table). `hidden_column` / `unknown_column` / `invalid_filter`; a viewId the caller cannot read → `not_found`. */
  async put(ctx: TenantContext, tableId: string, req: PutUserTableStateRequest): Promise<UserTableState> {
    const plain = await this.#viewable(ctx, tableId);
    return this.db.withTenant(ctx, async (tx) => {
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      const access = await withPredicateColumns(tx, meta, plain, ctx.actor);
      const predicates = predicateOf(access);
      validateClauses(meta, req.filters, predicates);
      const sorts = req.sorts ?? (req.sort ? [req.sort] : []);
      for (const s of sorts) assertSortable(meta, s, predicates);
      if (req.groupBy !== null) assertGroupable(meta, req.groupBy, predicates);
      const search = normalizedSearch(req.search);
      // The layout is cosmetic: entries for unknown or hidden columns are dropped rather than refused, and a repeated key
      // keeps its first entry, so the stored layout is bounded by the table's visible columns.
      const seen = new Set<string>();
      const columns = pruneStale(meta, access, { filters: [], sorts: [], columns: req.columns, groupBy: null }).columns.filter(
        (c) => !seen.has(c.key) && !!seen.add(c.key),
      );
      if (req.viewId !== null) {
        if (!isUuid(req.viewId)) throw notFound();
        const v = await sql`
          select 1 from public.table_views
          where workspace_id = ${ctx.workspaceId}::uuid and id = ${req.viewId}::uuid and table_id = ${tableId}::uuid
            and (scope = 'shared' or owner_id = ${ctx.actor.userId}::uuid)`.execute(tx);
        if (v.rows.length === 0) throw notFound();
      }
      const row = (
        await sql<StateRow>`
          insert into public.table_user_state (workspace_id, user_id, table_id, filters, sort, search, columns, group_by, view_id)
          values (${ctx.workspaceId}::uuid, ${ctx.actor.userId}::uuid, ${tableId}::uuid, ${json(req.filters)}::jsonb, ${json(storedSorts(sorts))}::jsonb,
                  ${search}, ${json(columns)}::jsonb, ${json(req.groupBy)}::jsonb, ${req.viewId}::uuid)
          on conflict (workspace_id, user_id, table_id) do update
          set filters = excluded.filters, sort = excluded.sort, search = excluded.search, columns = excluded.columns,
              group_by = excluded.group_by, view_id = excluded.view_id, updated_at = now()
          returning ${STATE_COLUMNS}`.execute(tx)
      ).rows[0]!;
      return toState(row, { filters: req.filters, sorts, columns, groupBy: req.groupBy }, row);
    });
  }

  async #viewable(ctx: TenantContext, tableId: string) {
    const access = await this.access.effectiveAccess(ctx, tableId);
    if (!access.actions.includes('view')) throw notFound();
    return access;
  }
}

function toState(row: StateRow, kept: { filters: FilterItem[]; sorts: SortSpec[]; columns: ColumnLayout[]; groupBy: string | null }, src: StateRow): UserTableState {
  return {
    tableId: row.table_id,
    userId: row.user_id,
    filters: kept.filters,
    sort: kept.sorts[0] ?? null,
    sorts: kept.sorts,
    search: src.search ?? null,
    columns: kept.columns,
    groupBy: kept.groupBy,
    viewId: row.view_id,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}
