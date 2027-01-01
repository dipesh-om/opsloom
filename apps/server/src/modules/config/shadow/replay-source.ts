import type { CellValue, EffectiveAccess } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { selectRowById } from '../../engine/engine.service';
import { toRowDTO } from '../../rows/row-mapper';
import { withRole } from '../../tables/ddl/ddl-executor';
import { shadowBudget, withStatementTimeout } from './shadow-budget';
import { TableCatalog } from '../../tables/table-catalog';
import type { TableMeta } from '@wb/types';

/**
 * What a plan replays: the last `transition` entries of `run_history` of one workflow, each with the row it moved as that row was then and what happened.
 * Everything here is read (the reader transaction of a plan is read only); what is read is record data, so a case lives in memory only: it goes into no
 * finding, log or error (the caller reports counts and record keys).
 */

/** Cases per workflow when a plan names none (`--replay` unset or 0). */
export const REPLAY_DEFAULT = 200;
/** The most cases per workflow, whatever `--replay` asks for (the request schema allows more; a plan has a time budget, and a replay is evidence, not an audit). */
export const REPLAY_MAX = 1000;
/** A recorded answer this large or larger is not replayed (the ledger keeps it truncated, and a pre-call's answer is small). */
const ANSWER_MAX_BYTES = 64 * 1024;
const KEYS_PER_ROW = 200;

/** The number of cases to replay for a `--replay` value: unset, 0, negative or not a number is the default; above the maximum is the maximum. */
export function replayLimit(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return REPLAY_DEFAULT;
  return Math.min(Math.floor(n), REPLAY_MAX);
}

/** What the ledger kept of a pre-call's answer (`status_code`, `output`). */
export interface RecordedCall {
  status: number | null;
  output: unknown;
}

export interface ReplayCase {
  runId: string;
  /** `table #record number` of the row the run is bound to, else `workflow #run number`. */
  recordKey: string;
  transitionKey: string;
  /** When the move happened (the `run_history` timestamp, with its microseconds, as text). */
  at: string;
  /** The row as it was just before the move (the current row with the later changes of `row_history` taken back); null when the run is bound to no row. */
  rowSnapshot: Record<string, unknown> | null;
  /** The run is bound to a row that can no longer be read (deleted, or the table dropped): the case cannot be judged. */
  rowMissing: boolean;
  /** The row changed more often after the move than the replay reads: it cannot be rebuilt as it was, so the case cannot be judged. */
  rowIncomplete: boolean;
  input: Record<string, unknown>;
  actor: { id: string | null; attributes: Record<string, unknown> };
  /** By pre-call key: the answer the ledger holds (a pre-call that was skipped, failed to leave a record or whose answer was too large has none). */
  recordedCalls: Record<string, RecordedCall>;
  observed: {
    /** The key of the state the move ended in. */
    toState: string | null;
    /** What the move wrote to the row (`row_history` of that run at that instant): column key to new value. */
    columns: Record<string, unknown>;
    /** What the move wrote to the run variables (`run_history.changes`): path to new value. */
    context: Record<string, unknown>;
  };
}

export interface ReplaySource {
  cases: ReplayCase[];
  /** The time budget ran out before every case was read. */
  truncated: boolean;
  /** How many cases the history held for this request (the newest `limit` of them): the cases read are fewer when `truncated`. */
  planned: number;
}

const catalog = new TableCatalog();
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

interface HistoryRow {
  id: string;
  run_id: string;
  transition_key: string;
  actor_id: string | null;
  input: unknown;
  changes: unknown;
  steps: unknown;
  at: string;
  to_key: string | null;
  run_no: string;
  table_id: string | null;
  row_id: string | null;
}

/** `{path: {from, to}}` (the diff of the run context a move wrote) as path to new value. */
function contextWrites(changes: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObject(changes)) return out;
  for (const [path, d] of Object.entries(changes)) if (isObject(d) && Object.hasOwn(d, 'to')) out[path] = d.to;
  return out;
}

const callIdsOf = (steps: unknown): Map<string, string> => {
  const out = new Map<string, string>();
  if (!Array.isArray(steps)) return out;
  for (const s of steps) if (isObject(s) && s.stage === 'pre_calls' && typeof s.key === 'string' && typeof s.callId === 'string') out.set(s.key, s.callId);
  return out;
};

/**
 * The last `n` cases of a workflow, newest first. `tx` is a read-only transaction as the tenant (a plan check's `reader`); the reads are tenant-scoped (every
 * query names the workspace) and cancelled after the read budget. At most `n` cases and `deadlineAt` (a time in ms) bound the work.
 */
export async function replaySource(tx: Transaction<DB>, ws: string, workflowId: string, n: number, opts: { deadlineAt?: number; readMs?: number } = {}): Promise<ReplaySource> {
  const limit = replayLimit(n);
  return withStatementTimeout(tx, opts.readMs ?? shadowBudget.readMs, async () => {
    const history = (
      await sql<HistoryRow>`
        select h.id, h.run_id, h.transition_key, h.actor_id, h.input, h.changes, h.steps, h.created_at::text at, ts.key to_key, r.run_no::text run_no, r.table_id, r.row_id
        from public.run_history h
        join public.workflow_runs r on r.workspace_id = h.workspace_id and r.id = h.run_id
        left join public.states ts on ts.workspace_id = h.workspace_id and ts.id = h.to_state_id
        where h.workspace_id = ${ws}::uuid and r.workflow_id = ${workflowId}::uuid and h.kind = 'transition' and h.transition_key is not null
        order by h.created_at desc, h.id desc
        limit ${limit}`.execute(tx)
    ).rows;
    if (history.length === 0) return { cases: [], truncated: false, planned: 0 };

    // the pre-call answers the ledger holds, by call id (an answer of 64 KB or more, or a truncated one, is left out)
    const callIds = [...new Set(history.flatMap((h) => [...callIdsOf(h.steps).values()]))];
    const answers = new Map<string, RecordedCall>();
    if (callIds.length > 0) {
      const rows = (
        await sql<{ id: string; status_code: number | null; output: unknown; big: boolean }>`
          select id, status_code, case when pg_column_size(output) >= ${ANSWER_MAX_BYTES} then null else output end output, pg_column_size(output) >= ${ANSWER_MAX_BYTES} big
          from public.integration_calls where workspace_id = ${ws}::uuid and id = any(${callIds}::uuid[])`.execute(tx)
      ).rows;
      for (const r of rows) {
        if (r.big || r.output === null || (isObject(r.output) && r.output.truncated === true)) continue;
        answers.set(r.id, { status: r.status_code, output: r.output });
      }
    }

    // the attributes of the people who moved the runs (the actor's attributes feed the access conditions of a transition)
    const actorIds = [...new Set(history.flatMap((h) => (h.actor_id ? [h.actor_id] : [])))];
    const attrs = new Map<string, Record<string, unknown>>();
    if (actorIds.length > 0) {
      const rows = (await sql<{ user_id: string; attributes: unknown }>`select user_id, attributes from public.workspace_members where workspace_id = ${ws}::uuid and user_id = any(${actorIds}::uuid[])`.execute(tx)).rows;
      for (const r of rows) attrs.set(r.user_id, isObject(r.attributes) ? r.attributes : {});
    }

    const metas = new Map<string, TableMeta | null>();
    const metaOf = async (tableId: string): Promise<TableMeta | null> => {
      if (!metas.has(tableId)) metas.set(tableId, await catalog.load(tx, tableId, { workspaceId: ws }).catch(() => null));
      return metas.get(tableId)!;
    };

    const cases: ReplayCase[] = [];
    let truncated = false;
    for (const h of history) {
      if (opts.deadlineAt !== undefined && Date.now() > opts.deadlineAt) {
        truncated = true;
        break;
      }
      let rowSnapshot: Record<string, unknown> | null = null;
      let rowMissing = false;
      let rowIncomplete = false;
      let recordKey = `workflow #${h.run_no}`;
      const columns: Record<string, unknown> = {};
      if (h.table_id !== null && h.row_id !== null) {
        const meta = await metaOf(h.table_id);
        const rec = meta ? await withRole(tx, 'wb_app', async () => (await selectRowById(meta, h.row_id!).execute(tx)).rows[0] as Record<string, unknown> | undefined) : undefined;
        if (!meta || !rec) rowMissing = true;
        else {
          recordKey = `${meta.table.key} #${String(rec.row_no)}`;
          const access = { actions: [], columns: Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, 'edit'])) } as unknown as EffectiveAccess;
          const values: Record<string, unknown> = { ...(toRowDTO(meta, rec, access).values as Record<string, CellValue>) };
          // the row as it was: the changes written at or after the move, newest first, taken back (the move's own write is at its own instant)
          const later = (
            await sql<{ run_id: string | null; same: boolean; changes: unknown }>`
              select run_id, created_at = ${h.at}::timestamptz as same, changes from public.row_history
              where workspace_id = ${ws}::uuid and table_id = ${h.table_id}::uuid and row_id = ${h.row_id}::uuid and created_at >= ${h.at}::timestamptz
              order by created_at desc, id desc limit ${KEYS_PER_ROW + 1}`.execute(tx)
          ).rows;
          // more than the replay reads: the row would be rolled back only in part, and judged as if it were whole
          if (later.length > KEYS_PER_ROW) rowIncomplete = true;
          for (const e of later.slice(0, KEYS_PER_ROW)) {
            const list = Array.isArray(e.changes) ? e.changes : [];
            for (const c of list) {
              if (!isObject(c) || typeof c.column !== 'string') continue;
              if (Object.hasOwn(values, c.column)) values[c.column] = c.old as CellValue;
              if (e.same && e.run_id === h.run_id && Object.hasOwn(c, 'new')) columns[c.column] = c.new;
            }
          }
          rowSnapshot = rowIncomplete ? null : values;
        }
      }
      const calls: Record<string, RecordedCall> = {};
      for (const [key, id] of callIdsOf(h.steps)) {
        const a = answers.get(id);
        if (a) calls[key] = a;
      }
      cases.push({
        runId: h.run_id,
        recordKey,
        transitionKey: h.transition_key,
        at: h.at,
        rowSnapshot,
        rowMissing,
        rowIncomplete,
        input: isObject(h.input) ? h.input : {},
        actor: { id: h.actor_id, attributes: (h.actor_id && attrs.get(h.actor_id)) || {} },
        recordedCalls: calls,
        observed: { toState: h.to_key, columns, context: contextWrites(h.changes) },
      });
    }
    return { cases, truncated, planned: history.length };
  });
}
