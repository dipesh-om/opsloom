import { Injectable } from '@nestjs/common';
import { isUuid, type RunSummaryDTO } from '@wb/types';
import { sql } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { PlatformError } from '../../../common/errors';
import type { RunStepEntry, RunStepHistoryPage, RunSummaryPort } from '../../rows/ports';
import { RunAccess, RunAccessCache } from './run-access';
import { FROM, SUMMARY, type SummaryRow, toSummary } from './runs.service';

/**
 * (Task 18b, Rev 7 H10) D's implementation of A's `RUN_SUMMARY` port, so A never reads `workflow_runs`.
 *
 * - `latestByRows`: the newest run of each (row, status column) of one table, in one query over the
 *   `workflow_runs (workspace_id, table_id, row_id)` index (a restarted row reports only its newest run; a row without runs is
 *   absent). Only runs the caller may read are returned (`RunAccess`, the rule of the runs endpoints).
 * - `chain`: the run's own chain, `{depth, rootRunId}` (`rootRunId` of a root run is its own id): the defaults of A's
 *   `RowWriteOptions.depth/rootRunId` for a write made by that run. An unknown run (or one in another workspace, or one the caller
 *   may not read) is `{depth: 0, rootRunId: null}`, as for a write with no run.
 *
 * Deviation from the plan's file list: lives in `pipeline/` rather than core, because it uses `RunAccess` (a core file may not
 * import `pipeline/`).
 */
@Injectable()
export class RunSummaryService implements RunSummaryPort {
  constructor(
    private readonly db: DbService,
    private readonly access: RunAccess,
  ) {}

  async latestByRows(ctx: TenantContext, tableId: string, rowIds: string[]): Promise<Record<string, Record<string, RunSummaryDTO[]>>> {
    const ids = [...new Set(rowIds.filter(isUuid).map((i) => i.toLowerCase()))];
    if (ids.length === 0 || !isUuid(tableId)) return {};
    const rows = await this.db.withTenantRead(ctx, async (tx) => {
      const r = await sql<SummaryRow>`
        select ${SUMMARY} from ${FROM}
        where r.workspace_id = ${ctx.workspaceId}::uuid and r.table_id = ${tableId.toLowerCase()}::uuid
          and r.row_id = any(${ids}::uuid[]) and r.status_column_id is not null
          and (r.row_id, r.status_column_id, r.started_at, r.id) in (
            select distinct on (l.row_id, l.status_column_id) l.row_id, l.status_column_id, l.started_at, l.id
            from public.workflow_runs l
            where l.workspace_id = ${ctx.workspaceId}::uuid and l.table_id = ${tableId.toLowerCase()}::uuid
              and l.row_id = any(${ids}::uuid[]) and l.status_column_id is not null
            order by l.row_id, l.status_column_id, l.started_at desc, l.id desc)
        order by r.row_id, r.started_at desc, r.id desc`.execute(tx);
      return r.rows;
    });
    if (rows.length === 0) return {};
    const readable = await this.access.readable(
      ctx,
      rows.map((r) => ({ id: r.id, workflowId: r.workflowId, tableId: r.tableId, rowId: r.rowId, startedBy: r.startedBy })),
      new RunAccessCache(),
    );
    const out: Record<string, Record<string, RunSummaryDTO[]>> = {};
    for (const r of rows) {
      if (!readable.has(r.id) || r.rowId === null || r.statusColumnId === null) continue;
      ((out[r.rowId] ??= {})[r.statusColumnId] ??= []).push(toSummary(r));
    }
    return out;
  }

  async chain(ctx: TenantContext, runId: string): Promise<{ depth: number; rootRunId: string | null }> {
    const none = { depth: 0, rootRunId: null };
    if (!isUuid(runId)) return none;
    const run = await this.db.withTenantRead(ctx, (tx) =>
      tx
        .selectFrom('workflow_runs')
        .select(['id', 'workflow_id', 'table_id', 'row_id', 'started_by', 'depth', 'root_run_id'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', runId.toLowerCase())
        .executeTakeFirst(),
    );
    if (!run) return none;
    if (!(await this.access.canRead(ctx, { id: run.id, workflowId: run.workflow_id, tableId: run.table_id, rowId: run.row_id, startedBy: run.started_by }))) return none;
    return { depth: run.depth, rootRunId: run.root_run_id ?? run.id };
  }

  /** The state path of a row for one status column (see `RunSummaryPort.history`): `run_history` entries that moved a run into a state, over the readable runs. */
  async history(ctx: TenantContext, tableId: string, rowId: string, statusColumnId: string, page: { cursor?: string; limit: number }): Promise<RunStepHistoryPage> {
    const empty = { items: [], nextCursor: null };
    if (![tableId, rowId, statusColumnId].every(isUuid)) return empty;
    const limit = Math.min(200, Math.max(1, Math.trunc(page.limit)));
    let after: { at: string; id: string } | null = null;
    if (page.cursor !== undefined) {
      const m = /^([0-9T:. +-]{19,40})\|([0-9a-f-]{36})$/i.exec(Buffer.from(page.cursor, 'base64url').toString('utf8'));
      if (!m) throw new PlatformError('validation_failed', 'The cursor is not valid', { issues: [{ path: ['cursor'], message: 'The cursor is not valid' }] });
      after = { at: m[1]!, id: m[2]!.toLowerCase() };
    }
    const rows = await this.db.withTenantRead(ctx, async (tx) => {
      const runs = (
        await sql<{ id: string; workflowId: string; tableId: string; rowId: string; startedBy: string | null }>`
          select id, workflow_id as "workflowId", table_id as "tableId", row_id as "rowId", started_by as "startedBy" from public.workflow_runs
          where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId.toLowerCase()}::uuid and row_id = ${rowId.toLowerCase()}::uuid and status_column_id = ${statusColumnId.toLowerCase()}::uuid
          order by started_at desc, id desc limit 500`.execute(tx)
      ).rows;
      if (runs.length === 0) return [];
      const readable = await this.access.readable(ctx, runs, new RunAccessCache());
      const ids = runs.filter((r) => readable.has(r.id)).map((r) => r.id);
      if (ids.length === 0) return [];
      return (
        await sql<{ id: string; runId: string; runNo: number; kind: string; fromKey: string | null; fromName: string | null; toKey: string; toName: string; transitionKey: string | null; actorKind: string | null; actorId: string | null; at: Date; cursorAt: string }>`
          select h.id, h.run_id as "runId", r.run_no as "runNo", h.kind, fs.key as "fromKey", fs.name as "fromName", ts.key as "toKey", ts.name as "toName",
                 h.transition_key as "transitionKey", h.actor_kind as "actorKind", h.actor_id as "actorId", h.created_at as at, h.created_at::text as "cursorAt"
          from public.run_history h
          join public.workflow_runs r on r.workspace_id = h.workspace_id and r.id = h.run_id
          join public.states ts on ts.workspace_id = h.workspace_id and ts.id = h.to_state_id
          left join public.states fs on fs.workspace_id = h.workspace_id and fs.id = h.from_state_id
          where h.workspace_id = ${ctx.workspaceId}::uuid and h.run_id = any(${ids}::uuid[]) and h.to_state_id is not null
            ${after ? sql`and (h.created_at, h.id) < (${after.at}::timestamptz, ${after.id}::uuid)` : sql``}
          order by h.created_at desc, h.id desc limit ${limit + 1}`.execute(tx)
      ).rows;
    });
    const more = rows.length > limit;
    const slice = rows.slice(0, limit);
    const items: RunStepEntry[] = slice.map((r) => ({
      id: r.id,
      runId: r.runId,
      runNo: Number(r.runNo),
      kind: r.kind,
      fromState: r.fromKey === null ? null : { key: r.fromKey, name: r.fromName ?? r.fromKey },
      toState: { key: r.toKey, name: r.toName },
      transitionKey: r.transitionKey,
      actorKind: r.actorKind,
      actorId: r.actorId,
      at: new Date(r.at).toISOString(),
    }));
    const last = slice[slice.length - 1];
    return { items, nextCursor: more && last ? Buffer.from(`${last.cursorAt}|${last.id}`).toString('base64url') : null };
  }
}
