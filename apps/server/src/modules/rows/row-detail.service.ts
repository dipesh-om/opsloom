import { Inject, Injectable } from '@nestjs/common';
import type {
  AssigneeDTO,
  AttachmentDTO,
  ColumnDTO,
  EffectiveAccess,
  AvailableTransitionDTO,
  LinkRef,
  RowDetailDTO,
  RowDTO,
  ResolvedAccess,
  RunSummaryDTO,
  StatusPanelDTO,
  TableAction,
  TableMeta,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { tableRef } from '../tables/ddl/physical';
import { toMyAccessDTO } from '../../common/access/my-access';
import { visibleColumns } from '../../common/access/column-guard';
import { predicateSql } from '../../common/access/predicate';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { TableCatalog } from '../tables/table-catalog';
import { AVAILABLE_TRANSITIONS, type AvailableTransitionsProvider, RUN_SUMMARY, type RunSummaryPort } from './ports';
import { displayId } from './row-mapper';
import { hiddenReadKeys, lockHiddenForRows } from './row-lock-hidden';
import { isHidden, isVisible } from '../../common/access/column-levels';
import { RowsService } from './rows.service';

/** The first N visible incoming-link rows shown inline (`linksIn[].rows`); `total` still counts every visible one. */
const LINKS_IN_LIMIT = 20;

interface LinkColumnRow {
  table_id: string;
  key: string;
}

/**
 * 02-interfaces.md §3 RowsModule: `RowDetailService.get(ctx, meta, rowId): Promise<RowDetailDTO>` behind
 * `GET /v1/tables/:id/rows/:rowId`. `linksOut` for the row's own link columns, `linksIn` per OTHER live table's link
 * column that targets this table (first 20 visible rows + total), `statuses` per `table_workflows` binding (current
 * value, latest runs via D's `RUN_SUMMARY` port, available transitions via `AVAILABLE_TRANSITIONS` — both A-bound
 * no-ops until D's `EngineModule` rebinds them, Rev 7 H10; A never reads the engine's run table), `attachments`/`assignees`/
 * `following` from P's skeleton tables (`row_attachments`/`row_assignees`/`row_followers`, read directly here until
 * P's `CollabModule` owns them), `access` a client-safe `MyAccessDTO` derived from `ResolvedAccess`.
 */
/** The reader's columns, plus (CE-A3) a column this row shows masked, flagged `masked` so the client can label the cell. */
function detailColumns(access: EffectiveAccess, meta: TableMeta, row: RowDTO): ColumnDTO[] {
  const seen = new Set(visibleColumns(access, meta).map((c) => c.key));
  const maskedKeys = new Set(row.masked ?? []);
  return [...meta.columnsByKey.values()]
    .filter((c) => !c.deletedAt && (seen.has(c.key) || maskedKeys.has(c.key)))
    .map((c) => (maskedKeys.has(c.key) && !seen.has(c.key) ? { ...c, masked: true } : c));
}

@Injectable()
export class RowDetailService {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly rows: RowsService,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
    @Inject(RUN_SUMMARY) private readonly runSummary: RunSummaryPort,
    @Inject(AVAILABLE_TRANSITIONS) private readonly availableTransitions: AvailableTransitionsProvider,
  ) {}

  async get(ctx: TenantContext, meta: TableMeta, rowId: string): Promise<RowDetailDTO> {
    const access = await this.rowAccess.effectiveAccess(ctx, meta.table.id);
    if (!access.actions.includes('view')) throw notFound();
    // RowsService.get re-resolves access and row-scope visibility itself (it is also a standalone, independently
    // consumed API, 02 §3) — the extra round trip is accepted here for correctness over a second, easily-stale copy.
    const row = await this.rows.get(ctx, meta, rowId, { masks: true });

    return this.db.withTenant(ctx, async (tx) => {
      const linksOut = computeLinksOut(meta, row);
      const linksIn = await this.computeLinksIn(tx, ctx, meta, rowId);
      const statuses = await this.computeStatuses(ctx, meta, row, access);
      const attachments = await loadAttachments(tx, meta, rowId);
      const assignees = await loadAssignees(tx, meta, rowId);
      const following = ctx.actor.kind === 'user' && ctx.actor.userId ? await isFollowing(tx, meta, rowId, ctx.actor.userId) : false;

      return {
        row,
        columns: detailColumns(access, meta, row),
        access: toMyAccessDTO(access),
        statuses,
        linksOut,
        linksIn,
        attachments,
        assignees,
        following,
      };
    });
  }

  /**
   * Every live `link` column whose `linkTableId` is this table — including a link column defined on THIS table
   * itself (a self-referencing column, e.g. "parent"/"blocked by"): those are legitimate incoming links too (every
   * other row whose "parent" points at this one), just seen from the opposite direction of `linksOut`'s own entry
   * for the same column. For each, the first `LINKS_IN_LIMIT` rows (by row_no) whose link cell equals `rowId`, not
   * archived, and visible under that table's own `rowPredicate.view` for this actor — plus the total visible count.
   * A target table this actor cannot `view` at all is left out entirely (best effort, same posture as link-title
   * hydration).
   */
  private async computeLinksIn(
    tx: Transaction<DB>,
    ctx: TenantContext,
    meta: TableMeta,
    rowId: string,
  ): Promise<RowDetailDTO['linksIn']> {
    const cols = (
      await sql<LinkColumnRow>`
        select table_id, key from public.data_columns
        where workspace_id = ${meta.table.workspaceId}::uuid and type = 'link' and link_table_id = ${meta.table.id}::uuid
          and deleted_at is null
        order by table_id, position`.execute(tx)
    ).rows;
    if (cols.length === 0) return [];

    const out: RowDetailDTO['linksIn'] = [];
    for (const c of cols) {
      let otherMeta: TableMeta;
      try {
        otherMeta = await this.catalog.load(tx, c.table_id, { workspaceId: meta.table.workspaceId });
      } catch {
        continue; // gone/unreadable since the columns list was read
      }
      const linkCol = otherMeta.columnsByKey.get(c.key);
      if (!linkCol || linkCol.type !== 'link' || linkCol.deletedAt !== null) continue;

      const otherAccess = await this.rowAccess.effectiveAccess({ ...ctx, workspaceId: meta.table.workspaceId }, c.table_id);
      if (!otherAccess.actions.includes('view')) continue;
      // The link column itself hidden for the viewer: which of those rows point here is that column's data.
      if (isHidden(otherAccess.columns, linkCol.key)) continue;
      const pred = otherAccess.rowPredicate.view ?? null;

      const { rel, guard } = tableRef(otherMeta);
      const colIdent = sql.id(linkCol.physicalName);
      const cond = pred ? sql`and (${predicateSql(pred)})` : sql``;
      const titleCol = otherMeta.table.titleColumnId ? [...otherMeta.columnsByKey.values()].find((cc) => cc.id === otherMeta.table.titleColumnId) : undefined;
      // A title column hidden for the viewer never reaches the response (title null, same rule as link cells).
      const titleHidden = titleCol !== undefined && isHidden(otherAccess.columns, titleCol.key);
      const titleExpr = titleCol && !titleHidden ? sql`${sql.id(titleCol.physicalName)}::text` : sql`null`;

      // the status columns come along: a `hidden` state lock on the title column hides it on a row in that state
      const statusCols = hiddenReadKeys(otherMeta, ctx.actor, otherAccess).flatMap((k) => (otherMeta.columnsByKey.get(k) ? [otherMeta.columnsByKey.get(k)!.physicalName] : []));
      const statusSel = statusCols.length > 0 ? sql`, ${sql.join(statusCols.map((n) => sql`r.${sql.id(n)} as ${sql.id(n)}`))}` : sql``;
      const rowsRes = await sql<Record<string, unknown> & { id: string; row_no: string; title: string | null }>`
        select id, row_no, ${titleExpr} as title${statusSel} from ${rel} as r
        where ${guard} and ${colIdent} = ${rowId}::uuid and archived_at is null ${cond}
        order by row_no limit ${LINKS_IN_LIMIT}`.execute(tx);
      const totalRes = await sql<{ n: string }>`
        select count(*)::int n from ${rel} as r where ${guard} and ${colIdent} = ${rowId}::uuid and archived_at is null ${cond}`.execute(tx);

      const lockedRows = titleCol ? await lockHiddenForRows(tx, otherMeta, otherAccess, ctx.actor, rowsRes.rows) : new Map<string, Set<string>>();
      const rows: LinkRef[] = rowsRes.rows.map((r) => {
        if (titleCol && lockedRows.get(r.id)?.has(titleCol.key)) return { id: r.id, title: null };
        const trimmed = typeof r.title === 'string' ? r.title.trim() : '';
        if (titleHidden) return { id: r.id, title: null };
        return { id: r.id, title: trimmed !== '' ? trimmed : displayId(otherMeta.table.recordPrefix, Number(r.row_no)) };
      });
      out.push({ tableId: c.table_id, columnKey: c.key, rows, total: Number(totalRes.rows[0]?.n ?? 0) });
    }
    return out;
  }

  /** One `StatusPanelDTO` per `table_workflows` binding of `meta`, batching `RUN_SUMMARY`/`AVAILABLE_TRANSITIONS`. */
  private async computeStatuses(ctx: TenantContext, meta: TableMeta, row: RowDTO, access: ResolvedAccess): Promise<StatusPanelDTO[]> {
    // A binding whose status column the reader cannot see (hidden or deleted) is left out whole: its run, runs and transitions
    // would show state the column hides, and an entry with only an id would say the column exists
    const bound = meta.table.workflows.flatMap((wf) => {
      const col = [...meta.columnsByKey.values()].find((c) => c.id === wf.statusColumnId && c.deletedAt === null && isVisible(access.columns, c.key));
      return col ? [{ wf, col }] : [];
    });
    if (bound.length === 0) return [];
    const runsByRow = await this.runSummary.latestByRows(ctx, meta.table.id, [row.id]);
    const runsByStatusColumn = runsByRow[row.id] ?? {};

    const allRunIds = [...new Set(Object.values(runsByStatusColumn).flatMap((rs: RunSummaryDTO[]) => rs.map((r) => r.id)))];
    const available = allRunIds.length > 0 ? await this.availableTransitions(ctx, allRunIds) : {};

    return bound.map(({ wf, col }) => {
      const state = (row.values[col.key] as string | null | undefined) ?? null;
      const runs = runsByStatusColumn[wf.statusColumnId] ?? [];
      const run = runs[0] ?? null;
      return {
        statusColumnId: wf.statusColumnId,
        workflowId: wf.workflowId,
        state,
        run,
        runs,
        available: run ? (available[run.id] ?? []) : ([] as AvailableTransitionDTO[]),
      };
    });
  }
}

/** `linksOut`: every live `link` column with a non-null value the actor could see (already stripped in `row.values`). */
function computeLinksOut(meta: TableMeta, row: RowDTO): RowDetailDTO['linksOut'] {
  const out: RowDetailDTO['linksOut'] = [];
  for (const col of meta.columnsByKey.values()) {
    if (col.type !== 'link' || col.deletedAt !== null) continue;
    const v = row.values[col.key];
    if (v && typeof v === 'object' && 'id' in v) out.push({ columnKey: col.key, row: v as LinkRef });
  }
  return out;
}

async function loadAttachments(tx: Transaction<DB>, meta: TableMeta, rowId: string): Promise<AttachmentDTO[]> {
  const rows = await sql<{ id: string; path: string; name: string; size: string; mime: string | null; uploaded_by: string | null; created_at: string }>`
    select id, path, name, size, mime, uploaded_by, created_at from public.row_attachments
    where workspace_id = ${meta.table.workspaceId}::uuid and table_id = ${meta.table.id}::uuid and row_id = ${rowId}::uuid
      and deleted_at is null
    order by created_at`.execute(tx);
  return rows.rows.map((r) => ({
    id: r.id,
    path: r.path,
    name: r.name,
    size: Number(r.size),
    mime: r.mime ?? '',
    uploadedBy: r.uploaded_by,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

async function loadAssignees(tx: Transaction<DB>, meta: TableMeta, rowId: string): Promise<AssigneeDTO[]> {
  const rows = await sql<{ user_id: string; status_column_id: string | null; assigned_by: string | null; assigned_at: string }>`
    select user_id, status_column_id, assigned_by, assigned_at from public.row_assignees
    where workspace_id = ${meta.table.workspaceId}::uuid and table_id = ${meta.table.id}::uuid and row_id = ${rowId}::uuid
    order by assigned_at`.execute(tx);
  return rows.rows.map((r) => ({
    userId: r.user_id,
    statusColumnId: r.status_column_id,
    assignedBy: r.assigned_by,
    assignedAt: new Date(r.assigned_at).toISOString(),
  }));
}

async function isFollowing(tx: Transaction<DB>, meta: TableMeta, rowId: string, userId: string): Promise<boolean> {
  const r = await sql<{ ok: boolean }>`
    select exists(
      select 1 from public.row_followers
      where workspace_id = ${meta.table.workspaceId}::uuid and table_id = ${meta.table.id}::uuid and row_id = ${rowId}::uuid and user_id = ${userId}::uuid
    ) ok`.execute(tx);
  return r.rows[0]?.ok === true;
}
