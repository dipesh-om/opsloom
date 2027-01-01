import { sql, type RawBuilder, type Transaction } from 'kysely';
import type { ActivityKind } from '@wb/types';
import type { DB } from '../../db/schema.generated';
import { tableRef, type TableRefInput } from '../tables/ddl/physical';

/** Fixed-width UTC ISO with microseconds: lexicographic order = time order, and exact for the cursor (no JS Date). */
const ISO_US = (col: string): RawBuilder<string> => sql.raw(`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

export interface FeedRow {
  id: string;
  kind: ActivityKind;
  at: string;
  actorId: string | null;
  data: Record<string, unknown>;
}

export interface FeedQuery {
  workspaceId: string;
  tableId: string;
  rowId: string;
  /** The tenant table's physical relation: the row itself supplies `created` (created_at / created_by). */
  ref: TableRefInput;
  viewerId: string;
  /** Holds `monitor_runs`: may see deleted comments. */
  monitor: boolean;
  kinds: ActivityKind[] | null;
  /** Keyset: strictly older than `(at, id)`. `at` is microsecond ISO text, compared as timestamptz (never a JS Date). */
  before: { at: string; id: string } | null;
}

/**
 * One `union all` over every source. EVERY branch is filtered by `workspace_id`, `table_id` AND the row: row ids are
 * only unique per physical table (`CreateRowRequest.id` is client-chosen), so a `row_id`-only filter would leak another
 * table's comments, notes, attachments and history into this row's feed. Each branch is also cut down to its own
 * newest `limit` entries (kinds filter + keyset + `order by at desc, id desc limit`) before the union, and the row's
 * `created` reference is computed once in a CTE. The final sort is `(at desc, id desc)` (ids are UUIDv7, so unique).
 *
 * Kinds of one `row_history` entry: `assignment` (a `_assignees*` change), else `created` (the row's first non-assignee
 * entry written in the transaction that created the row, i.e. `created_at` equal to the row's), else `inflow` /
 * `workflow_write` by origin, else `edit`. A row created with no cell values writes no history, so when no such entry
 * exists a synthetic `created` item is derived from the row itself: id = the row id (stable, unique in the feed,
 * never equal to another item's id), `at`/`actor` = the row's `created_at`/`created_by`, `origin` = null (not recorded).
 *
 * Not shown, by design (plan: run history is `start` / `transition`): `run_history` kinds `signal` and `timer`.
 * Raw `changes` are returned; stripping is the service's. `data.guardAt` is when the entry was WRITTEN: its own time, except an
 * imported (migration) entry, dated in the old system, whose write time is its batch's; the column-recreated guard compares that.
 */
export async function selectFeed(tx: Transaction<DB>, q: FeedQuery, limit: number): Promise<FeedRow[]> {
  const ws = sql`${q.workspaceId}::uuid`;
  const row = sql`${q.rowId}::uuid`;
  const table = sql`${q.tableId}::uuid`;
  const { rel, guard } = tableRef(q.ref);
  const kinds = q.kinds ? sql`array[${sql.join(q.kinds.map((k) => sql`${k}`))}]::text[]` : sql`null::text[]`;
  const before = q.before ? sql`and (b.at, b.id) < (${q.before.at}::timestamptz, ${q.before.id}::uuid)` : sql``;
  /** A branch = its own filtered + ordered + limited slice; `body` yields (id, at, actor_id, kind, data). */
  const branch = (body: RawBuilder<unknown>) => sql`(select b.* from (${body}) b
    where (${kinds}::text[] is null or b.kind = any(${kinds}::text[])) ${before}
    order by b.at desc, b.id desc limit ${limit})`;

  const branches = [
    branch(sql`
      select h.id, h.created_at as at, h.actor_id,
        case
          when jsonb_path_exists(h.changes, '$[*] ? (@.column starts with "_assignees")') then 'assignment'
          when h.id = (select id from created_h) then 'created'
          when h.origin = 'inflow' then 'inflow'
          when h.origin = 'workflow' then 'workflow_write'
          else 'edit'
        end as kind,
        jsonb_build_object('origin', h.origin, 'changes', h.changes, 'runId', h.run_id, 'syncRunId', h.sync_run_id, 'syncName', s.name,
                           'guardAt', ${ISO_US('coalesce(mb.created_at, h.created_at)')}) as data
      from public.row_history h
      left join public.migration_batches mb on mb.workspace_id = h.workspace_id and mb.id = h.migration_batch_id
      left join public.inflow_runs ir on ir.workspace_id = h.workspace_id and ir.id = h.sync_run_id
      left join public.inflow_syncs s on s.workspace_id = ir.workspace_id and s.id = ir.sync_id
      where h.workspace_id = ${ws} and h.table_id = ${table} and h.row_id = ${row}`),
    branch(sql`
      select rm.row_id as id, rm.created_at as at, rm.created_by as actor_id, 'created'::text as kind,
        jsonb_build_object('origin', null) as data
      from row_meta rm
      where not exists (select 1 from created_h)`),
    branch(sql`
      select c.id, c.created_at as at, c.author_id as actor_id, c.kind,
        jsonb_build_object('commentId', c.id, 'title', c.title, 'body', c.body, 'mentions', to_jsonb(c.mentions),
                           'editedAt', ${ISO_US('c.edited_at')}, 'deleted', c.deleted_at is not null) as data
      from public.row_comments c
      where c.workspace_id = ${ws} and c.table_id = ${table} and c.row_id = ${row}
        and (c.deleted_at is null or ${q.monitor} or c.author_id = ${q.viewerId}::uuid)`),
    branch(sql`
      select a.id, a.created_at as at, a.uploaded_by as actor_id, 'attachment'::text as kind,
        jsonb_build_object('attachmentId', a.id, 'name', a.name, 'size', a.size::float8, 'mime', a.mime) as data
      from public.row_attachments a
      where a.workspace_id = ${ws} and a.table_id = ${table} and a.row_id = ${row} and a.deleted_at is null`),
    branch(sql`
      select rh.id, rh.created_at as at, rh.actor_id, 'transition'::text as kind,
        jsonb_build_object('runId', rh.run_id, 'workflowId', wr.workflow_id, 'statusColumnId', wr.status_column_id,
                           'from', fs.name, 'to', ts.name, 'transitionKey', rh.transition_key,
                           'input', rh.input, 'changes', rh.changes, 'steps', rh.steps) as data
      from public.run_history rh
      join public.workflow_runs wr on wr.workspace_id = rh.workspace_id and wr.id = rh.run_id
      left join public.states fs on fs.workspace_id = rh.workspace_id and fs.id = rh.from_state_id
      left join public.states ts on ts.workspace_id = rh.workspace_id and ts.id = rh.to_state_id
      where rh.workspace_id = ${ws} and wr.table_id = ${table} and wr.row_id = ${row} and rh.kind in ('start', 'transition')`),
    branch(sql`
      select ic.id, ic.created_at as at, ic.actor_id, 'integration'::text as kind,
        jsonb_build_object('callId', ic.id, 'operationKey', ic.operation_key, 'connectorKey', ic.connector_key,
                           'ok', ic.ok, 'statusCode', ic.status_code, 'durationMs', ic.duration_ms) as data
      from public.integration_calls ic
      where ic.workspace_id = ${ws} and ic.table_id = ${table} and ic.row_id = ${row}`),
  ];

  const res = await sql<FeedRow>`
    with row_meta as (select id as row_id, created_at, created_by from ${rel} where id = ${row}),
    created_h as (
      select f.id from public.row_history f, row_meta rm
      where f.workspace_id = ${ws} and f.table_id = ${table} and f.row_id = ${row}
        and f.created_at = rm.created_at
        and not jsonb_path_exists(f.changes, '$[*] ? (@.column starts with "_assignees")')
      order by f.created_at, f.id limit 1)
    select u.id, u.kind, ${ISO_US('u.at')} as at, u.actor_id as "actorId", u.data
    from (${sql.join(branches, sql` union all `)}) u
    where ${guard}
    order by u.at desc, u.id desc
    limit ${limit}`.execute(tx);
  return res.rows;
}
