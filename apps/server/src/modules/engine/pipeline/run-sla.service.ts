import { Injectable } from '@nestjs/common';
import { decodeCursor, encodeCursor, isUuid, type Page, type SlaDueRunDTO, type SlaQuery, type SlaRunDTO, type SortSpec } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { ISO } from '../ledger.service';
import { RunAccess, RunAccessCache, titleKey } from './run-access';
import { ISO_US_RE } from './runs.service';

const SORT: SortSpec = { column: 'due_at', dir: 'asc' };
const DEFAULT_LIMIT = 50;
const MAX_SCAN_ROUNDS = 10;
/** A timer is at risk once less than this share of its wait (arming to due) is left. Fixed, no setting. */
const AT_RISK_SHARE = 0.2;

type Row = Omit<SlaRunDTO, 'state'> & { startedBy: string | null; stateKey: string; stateName: string };

function decodeBefore(before: string): { at: string; id: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !ISO_US_RE.test(c.value) || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { at: c.value, id: c.id };
}

/**
 * The SLA view (SP3-00 R9-4): read-only. Each running run with a live (pending or queued) `run_timers` row is listed once, for its soonest timer, soonest due
 * first. No new clock and no new setting: `due_at` already holds business hours. Who sees a run is exactly `RunAccess.readable`, the rule
 * of the run list: an unreadable run is absent from the page and from every count, never marked.
 */
@Injectable()
export class RunSlaService {
  constructor(
    private readonly db: DbService,
    private readonly access: RunAccess,
  ) {}

  async list(ctx: TenantContext, q: SlaQuery): Promise<Page<SlaDueRunDTO>> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    let cursor = q.before ? decodeBefore(q.before) : null;
    if (q.workflow !== undefined && !isUuid(q.workflow)) throw new PlatformError('bad_request', 'workflow must be a uuid');
    const out: SlaDueRunDTO[] = [];
    const cache = new RunAccessCache();
    let more = false;
    for (let round = 0; round < MAX_SCAN_ROUNDS && out.length <= limit; round++) {
      const batchSize = Math.max(limit * 2, 20);
      const batch = await this.db.withTenantRead(ctx, async (tx) => {
        const outer = [sql`true`];
        if (q.status !== undefined) outer.push(sql`status = ${q.status}`);
        if (cursor) outer.push(sql`(due_at, "runId") > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
        const inner = [sql`r.workspace_id = ${ctx.workspaceId}::uuid`, sql`r.status = 'running'`];
        if (q.workflow !== undefined) inner.push(sql`r.workflow_id = ${q.workflow.toLowerCase()}::uuid`);
        if (q.state !== undefined) inner.push(sql`s.key = ${q.state}`);
        const r = await sql<Row & { due_at: string }>`
          select * from (
            select t."runId", t."runNo", t."workflowId", t."workflowName", t."stateKey", t."stateName", t."tableId", t."rowId", t."startedBy",
              t."timerKey", t.action, t.due_at, ${ISO('due_at')} as "dueAt",
              floor(extract(epoch from (due_at - now())) / 60)::int as "remainingMinutes",
              case when due_at <= now() then 'breached'
                   when now() >= due_at - (due_at - armed_at) * ${AT_RISK_SHARE}::float8 then 'at_risk'
                   else 'ok' end as status
            from (
              select distinct on (r.id) r.id as "runId", r.run_no::int as "runNo", r.workflow_id as "workflowId", w.name as "workflowName",
                s.key as "stateKey", s.name as "stateName", r.table_id as "tableId", r.row_id as "rowId", r.started_by as "startedBy",
                st.key as "timerKey", st.action, rt.due_at, rt.created_at as armed_at
              from public.workflow_runs r
              join public.run_timers rt on rt.workspace_id = r.workspace_id and rt.run_id = r.id and rt.status in ('pending', 'enqueued')
              join public.state_timers st on st.workspace_id = rt.workspace_id and st.id = rt.timer_id
              join public.workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id
              join public.states s on s.workspace_id = r.workspace_id and s.id = r.current_state_id
              where ${sql.join(inner, sql` and `)}
              order by r.id, rt.due_at, rt.id
            ) t
          ) x
          where ${sql.join(outer, sql` and `)}
          order by due_at, "runId" limit ${batchSize}`.execute(tx);
        return r.rows;
      });
      if (batch.length === 0) {
        more = false;
        break;
      }
      const readable = await this.access.readable(ctx, batch.map((r) => ({ id: r.runId, workflowId: r.workflowId, tableId: r.tableId, rowId: r.rowId, startedBy: r.startedBy })), cache);
      const shown = batch.filter((r) => readable.has(r.runId));
      const titles = await this.access.viewableTitles(ctx, shown, cache);
      for (const r of shown) out.push({ ...toDto(r), recordTitle: r.rowId === null ? null : (titles.get(titleKey(r.tableId as string, r.rowId)) ?? null) });
      const last = batch[batch.length - 1];
      cursor = { at: last.dueAt, id: last.runId };
      more = batch.length >= batchSize;
      if (!more) break;
    }
    const items = out.slice(0, limit);
    const tail = items[items.length - 1];
    if (out.length > limit && tail) return { items, nextCursor: encodeCursor({ value: tail.dueAt, id: tail.runId, sort: SORT }) };
    return { items, nextCursor: more && cursor ? encodeCursor({ value: cursor.at, id: cursor.id, sort: SORT }) : null };
  }
}

function toDto(r: Row): SlaRunDTO {
  const { stateKey, stateName, startedBy: _s, due_at: _d, ...rest } = r as Row & { due_at?: string };
  void _s;
  void _d;
  return { ...rest, state: { key: stateKey, name: stateName } };
}
