import { Inject, Injectable } from '@nestjs/common';
import { decodeCursor, encodeCursor, type InflowRun, type InflowRunDetailDTO, type LedgerQuery, type Page, type SortSpec } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isVisible } from '../../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../../common/access/row-access.port';
import { redactMatchReasons } from '../mapping/match-reasons';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { TableCatalog } from '../../tables/table-catalog';
import { InflowImportAccess } from '../csv/import-access';
import { RUN_COLUMNS, toRunDTO, type RunRow } from '../runtime/runs.service';

const RUN_SORT: SortSpec = { column: 'id', dir: 'desc' };
const DEFAULT_LIMIT = 50;
/** A run's detail carries at most this many errors (the page worker stores no more than that per run anyway). */
const DETAIL_ERRORS_MAX = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Run history reads (Track E Task 11): `GET /v1/inflow/syncs/:id/runs` and `GET /v1/inflow/runs/:id`. Readable with
 * `view_inflow_runs` or `manage_inflow` (`run_inflow_import` alone: CSV syncs only), and `view` on the sync's table (H-ACC-1). Everything is read through `withTenant`, so the RLS wall applies. Error
 * `sample`s are scrubbed and capped when they are written (page worker), never here.
 */
@Injectable()
export class InflowRunHistory {
  constructor(
    private readonly db: DbService,
    private readonly importAccess: InflowImportAccess,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
  ) {}

  /** Newest first (run ids are UUIDv7, so id order is creation order, queued runs included); keyset on `id`, `limit` ≤ 200. */
  async list(ctx: TenantContext, syncId: string, q: LedgerQuery): Promise<Page<InflowRun>> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const before = q.before === undefined ? null : decode(q.before);
    const tableId = await this.db.withTenant(ctx, async (tx) => {
      await this.#assertMayRead(tx, ctx);
      await this.importAccess.assertMayReadSync(tx, ctx, syncId);
      const sync = await tx.selectFrom('inflow_syncs').select('table_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', syncId).executeTakeFirst();
      return sync?.table_id ?? null;
    });
    if (tableId !== null) await this.#assertMayViewTable(ctx, tableId);
    return this.db.withTenant(ctx, async (tx) => {
      let sel = tx
        .selectFrom('inflow_runs')
        .select([...RUN_COLUMNS])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('sync_id', '=', syncId);
      if (q.status !== undefined) sel = sel.where('status', '=', q.status);
      if (before !== null) sel = sel.where(sql<boolean>`id < ${before}::uuid`);
      const rows = await sel.orderBy('id', 'desc').limit(limit + 1).execute();
      const items = rows.slice(0, limit).map((r) => toRunDTO(r as RunRow));
      const last = items[items.length - 1];
      return { items, nextCursor: rows.length > limit && last ? encodeCursor({ value: last.id, id: last.id, sort: RUN_SORT }) : null };
    });
  }

  /**
   * The run and up to 1,000 of its errors (oldest first). `404` for a run of another workspace. An error's `sample` is a
   * source record and its `rowRef` may be the upsert key's value: a caller who cannot see some column of the sync's table
   * gets no `sample`, and a `rowRef` only when it cannot be a hidden value (a line number, or a visible key column's value).
   */
  async detail(ctx: TenantContext, runId: string): Promise<InflowRunDetailDTO> {
    const { dto, tableId, keyColumn, keys, matched } = await this.db.withTenant(ctx, async (tx) => {
      await this.#assertMayRead(tx, ctx);
      const run = await tx
        .selectFrom('inflow_runs')
        .select([...RUN_COLUMNS])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw new PlatformError('not_found', 'Not found');
      await this.importAccess.assertMayReadSync(tx, ctx, run.sync_id);
      const errors = await tx
        .selectFrom('inflow_run_errors')
        .select(['id', 'run_id', 'row_ref', 'reason', 'sample'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('run_id', '=', runId)
        .orderBy('id')
        .limit(DETAIL_ERRORS_MAX)
        .execute();
      const sync = await tx
        .selectFrom('inflow_syncs')
        .select(['table_id', 'upsert_key_column_id', 'mapping'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', (run as RunRow).sync_id)
        .executeTakeFirst();
      if (!sync) throw new PlatformError('not_found', 'Not found');
      const table = errors.length > 0 ? await this.catalog.load(tx, sync.table_id, { workspaceId: ctx.workspaceId }) : null;
      const keyColumn = table?.table.columns.find((c) => c.id === sync.upsert_key_column_id)?.key ?? null;
      const dto: InflowRunDetailDTO = {
        run: toRunDTO(run as RunRow),
        errors: errors.map((e) => ({
          id: e.id,
          runId: e.run_id,
          rowRef: e.row_ref === null || e.row_ref === undefined ? null : typeof e.row_ref === 'string' ? e.row_ref : JSON.stringify(e.row_ref),
          reason: e.reason,
          sample: e.sample ?? null,
        })),
      };
      // each `matchBy` link column of the sync: its key, the linked table and that table's match column key
      const matched: Array<{ key: string; linkedTableId: string; matchKey: string | null }> = [];
      for (const m of errors.length > 0 && table ? ((sync.mapping ?? []) as Array<{ columnId: string; matchBy?: { columnId: string } }>) : []) {
        const link = table!.table.columns.find((c) => c.id === m.columnId);
        if (!m.matchBy || !link || !link.linkTableId) continue;
        const linked = await this.catalog.load(tx, link.linkTableId, { workspaceId: ctx.workspaceId }).catch(() => null);
        matched.push({ key: link.key, linkedTableId: link.linkTableId, matchKey: linked?.table.columns.find((c) => c.id === m.matchBy!.columnId)?.key ?? null });
      }
      return { dto, tableId: sync.table_id, keyColumn, keys: table?.table.columns.map((c) => c.key) ?? [], matched };
    });
    // the reader's own `view` on the table: the history is the table's, and a run of a table they cannot view is not theirs to read
    await this.#assertMayViewTable(ctx, tableId);
    if (dto.errors.length === 0) return dto;
    // column access is resolved outside the transaction (it opens its own)
    const levels = (await this.access.effectiveAccess(ctx, tableId)).columns;
    // A match reason quotes the looked-up value and says whether a row exists, is ambiguous or archived: it is shown only to a
    // reader who sees the link column, the linked table AND its match column (the rule the lookup itself follows).
    const unreadable = new Set<string>();
    for (const m of matched) {
      const linkedAccess = await this.access.effectiveAccess(ctx, m.linkedTableId).catch(() => null);
      const readable = isVisible(levels, m.key) && linkedAccess !== null && linkedAccess.actions.includes('view') && m.matchKey !== null && isVisible(linkedAccess.columns, m.matchKey);
      if (!readable) unreadable.add(m.key);
    }
    const shown = { ...dto, errors: dto.errors.map((e) => ({ ...e, reason: redactMatchReasons(e.reason, keys, unreadable) })) };
    return redactDetail(shown, keys.some((k) => !isVisible(levels, k)), keyColumn !== null && isVisible(levels, keyColumn));
  }

  /** `view` on the table, as for the table itself: without it the table (and so its history) is `not_found`. */
  async #assertMayViewTable(ctx: TenantContext, tableId: string): Promise<void> {
    if (!(await this.access.effectiveAccess(ctx, tableId)).actions.includes('view')) throw new PlatformError('not_found', 'Not found');
  }

  async #assertMayRead(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
    await this.importAccess.readMode(tx, ctx);
  }
}

/**
 * Drops what could carry a hidden column's value: every `sample` and a `rowRef` that is neither a line
 * number nor a visible key.
 */
export function redactDetail(dto: InflowRunDetailDTO, anyHidden: boolean, keyVisible: boolean): InflowRunDetailDTO {
  if (!anyHidden) return dto;
  return {
    run: dto.run,
    errors: dto.errors.map((e) => ({ ...e, sample: null, rowRef: keyVisible ? e.rowRef : lineOnly(e.rowRef) })),
  };
}

function lineOnly(ref: string | null): string | null {
  if (ref === null) return null;
  try {
    const v = JSON.parse(ref) as unknown;
    if (v !== null && typeof v === 'object' && typeof (v as { line?: unknown }).line === 'number') return JSON.stringify({ line: (v as { line: number }).line });
  } catch {
    // a plain string ref is the key's value
  }
  return null;
}

function decode(before: string): string {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, RUN_SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (!UUID_RE.test(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return c.id;
}
