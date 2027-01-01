import { Injectable } from '@nestjs/common';
import { MIGRATION_HISTORY_BATCH_MAX_ENTRIES, type MigrationHistoryRequest, type MigrationHistoryResult, uuidv5, validateCell } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { assertMigrationToken, type MigrationWriteToken } from '../../rows/migration-token';
import { tableRef } from '../../tables/ddl/physical';
import { TableCatalog } from '../../tables/table-catalog';

/** A fixed namespace of this platform (not a secret): an entry's id is derived from what it belongs to and the importer's own key. */
const HISTORY_NS = '6f0c1e0a-3d7b-5c1e-9a4e-0d5b7a1c2f43';

export type HistoryReason =
  | 'run_not_adopted'
  | 'run_moved'
  | 'row_not_found'
  | 'not_migrated_row'
  | 'duplicate_entry_key'
  | 'duplicate_target'
  | 'bad_at'
  | 'at_before_start'
  | 'at_after_adoption'
  | 'out_of_order'
  | 'unknown_state'
  | 'unknown_transition'
  | 'path_mismatch'
  | 'actor_not_member'
  | 'unknown_column'
  | 'system_column'
  | 'invalid_value'
  | 'history_conflict'
  | 'batch_entry_cap';

/** Reasons that describe the state of the data (409), not the shape of the request (422). */
const CONFLICTS = new Set<HistoryReason>(['run_moved', 'not_migrated_row', 'history_conflict', 'batch_entry_cap']);

interface Problem {
  section: 'runs' | 'rows';
  index: number;
  entry?: string;
  reason: HistoryReason;
  detail?: string;
}

interface Pending {
  kind: 'run' | 'row';
  id: string;
  insert: () => Promise<number>;
}

/**
 * CE-M3 (docs/architecture/design/ce-m3-history-import.md): write the old system's history for runs M2 adopted and rows M1 wrote, with their
 * original dates. Insert-only (`run_history`, `row_history`): no event, outbox, timer or notification, and the run, the row and its
 * version are never touched. Everything is checked first; any problem refuses the whole call. An entry's id comes from the
 * importer's own key, so a retry is `unchanged` and the same key with another body is a conflict, never an overwrite.
 */
@Injectable()
export class ImportHistoryService {
  constructor(private readonly catalog: TableCatalog) {}

  async import(tx: Transaction<DB>, ctx: TenantContext, token: MigrationWriteToken, batch: { id: string; tableId: string }, req: MigrationHistoryRequest): Promise<MigrationHistoryResult> {
    const ws = ctx.workspaceId;
    assertMigrationToken(token, ws);
    if (token.batchId !== batch.id) throw new PlatformError('internal', 'The migration token belongs to another batch');
    const table = await this.catalog.load(tx, batch.tableId, { workspaceId: ws });
    const now = (await sql<{ now: Date }>`select now() as now`.execute(tx)).rows[0]!.now.getTime();
    const note = `history:${batch.id}`;
    const problems: Problem[] = [];
    const pending: Pending[] = [];
    let inserted = 0;
    let unchanged = 0;

    const total = (req.runs ?? []).reduce((n, r) => n + r.entries.length, 0) + (req.rows ?? []).reduce((n, r) => n + r.entries.length, 0);
    const used = (await sql<{ n: number }>`select (inserted + unchanged)::int as n from public.migration_batches where workspace_id = ${ws}::uuid and id = ${batch.id}::uuid`.execute(tx)).rows[0]!.n;
    if (used + total > MIGRATION_HISTORY_BATCH_MAX_ENTRIES) {
      throw new PlatformError('conflict', `A history batch takes at most ${MIGRATION_HISTORY_BATCH_MAX_ENTRIES} entries; open another batch`, { reason: 'batch_entry_cap' });
    }

    const memberCache = new Map<string, boolean>();
    const isMember = async (userId: string): Promise<boolean> => {
      if (userId === token.systemUserId) return false;
      const hit = memberCache.get(userId);
      if (hit !== undefined) return hit;
      const ok = (await sql`select 1 from public.workspace_members where workspace_id = ${ws}::uuid and status = 'active' and user_id = ${userId}::uuid`.execute(tx)).rows.length > 0;
      memberCache.set(userId, ok);
      return ok;
    };

    // T11b: what the per-item checks read, once for the whole request. Nothing is written before every entry is checked, so these are the
    // states the per-item reads would have seen.
    const runRowIds = [...new Set((req.runs ?? []).map((r) => r.rowId.toLowerCase()))];
    const adoptedRuns = new Map<string, { id: string; version_id: string; started_at: Date; state_key: string; adopted_at: Date | null; moved: string }>();
    if (runRowIds.length > 0) {
      const found = await sql<{ workflow_id: string; row_id: string; id: string; version_id: string; started_at: Date; state_key: string; adopted_at: Date | null; moved: string }>`
        select a.workflow_id, a.row_id, r.id, r.version_id, r.started_at, s.key as state_key,
               (select h.created_at from public.run_history h
                 where h.workspace_id = r.workspace_id and h.run_id = r.id and h.kind = 'migrated' and h.from_state_id is null and h.transition_key is null
                   and h.note not like 'history:%' order by h.created_at, h.id limit 1) as adopted_at,
               (select count(*)::text from public.run_history m where m.workspace_id = r.workspace_id and m.run_id = r.id and m.kind <> 'migrated') as moved
        from public.migration_adoptions a
        join public.workflow_runs r on r.workspace_id = a.workspace_id and r.id = a.run_id
        join public.states s on s.workspace_id = r.workspace_id and s.id = r.current_state_id
        where a.workspace_id = ${ws}::uuid and a.table_id = ${table.table.id}::uuid and a.row_id = any(${runRowIds}::uuid[])`.execute(tx);
      for (const r of found.rows) adoptedRuns.set(`${r.workflow_id}/${r.row_id}`.toLowerCase(), r);
    }
    const graphs = new Map<string, Promise<{ states: Map<string, string>; transitions: Set<string> }>>();
    const graphOf = (versionId: string): Promise<{ states: Map<string, string>; transitions: Set<string> }> => {
      let g = graphs.get(versionId);
      if (!g) {
        g = (async () => ({
          states: new Map((await sql<{ id: string; key: string }>`select id, key from public.states where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows.map((s) => [s.key, s.id])),
          transitions: new Set((await sql<{ key: string }>`select key from public.transitions where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows.map((t) => t.key)),
        }))();
        graphs.set(versionId, g);
      }
      return g;
    };
    const { rel, guard } = tableRef(table);
    const rowIds = [...new Set((req.rows ?? []).map((r) => r.rowId.toLowerCase()))];
    const createdAt = new Map<string, Date>();
    const rowHistory = new Map<string, { total: number; other: number }>();
    if (rowIds.length > 0) {
      for (const r of (await sql<{ id: string; created_at: Date }>`select id, created_at from ${rel} where ${guard} and id = any(${rowIds}::uuid[])`.execute(tx)).rows) createdAt.set(r.id.toLowerCase(), r.created_at);
      for (const h of (
        await sql<{ row_id: string; total: string; other: string }>`
          select row_id, count(*)::text as total, (count(*) filter (where origin <> 'migration'))::text as other from public.row_history
          where workspace_id = ${ws}::uuid and table_id = ${table.table.id}::uuid and row_id = any(${rowIds}::uuid[]) group by row_id`.execute(tx)
      ).rows) {
        rowHistory.set(h.row_id.toLowerCase(), { total: Number(h.total), other: Number(h.other) });
      }
    }

    // ---- runs
    const seenRuns = new Set<string>();
    for (const [index, item] of (req.runs ?? []).entries()) {
      const fail = (reason: HistoryReason, entry?: string, detail?: string): void => void problems.push({ section: 'runs', index, reason, ...(entry ? { entry } : {}), ...(detail ? { detail } : {}) });
      const dupe = `${item.workflowId}/${item.rowId}`;
      if (seenRuns.has(dupe)) {
        fail('duplicate_target', undefined, 'the same workflow and row appear twice in one request');
        continue;
      }
      seenRuns.add(dupe);
      const run = adoptedRuns.get(`${item.workflowId}/${item.rowId}`.toLowerCase());
      if (!run) {
        fail('run_not_adopted');
        continue;
      }
      if (Number(run.moved) > 0) {
        fail('run_moved', undefined, 'a real transition has happened since the adoption');
        continue;
      }
      const { states, transitions } = await graphOf(run.version_id);
      const start = new Date(run.started_at).getTime();
      const end = run.adopted_at ? new Date(run.adopted_at).getTime() : now;
      const keys = new Set<string>();
      let last = -Infinity;
      const before = problems.length;
      const writes: Pending[] = [];
      for (const e of item.entries) {
        if (keys.has(e.key)) fail('duplicate_entry_key', e.key);
        keys.add(e.key);
        const at = new Date(e.at);
        if (Number.isNaN(at.getTime()) || at.getTime() < 0 || at.getTime() > now) fail('bad_at', e.key, 'must be a past instant no earlier than 1970');
        else if (at.getTime() < start) fail('at_before_start', e.key);
        else if (at.getTime() >= end) fail('at_after_adoption', e.key);
        else if (at.getTime() < last) fail('out_of_order', e.key);
        last = Math.max(last, at.getTime());
        const to = states.get(e.toStateKey);
        const from = e.fromStateKey === undefined ? null : (states.get(e.fromStateKey) ?? undefined);
        if (to === undefined || from === undefined) fail('unknown_state', e.key, to === undefined ? e.toStateKey : e.fromStateKey);
        if (e.transitionKey !== undefined && !transitions.has(e.transitionKey)) fail('unknown_transition', e.key, e.transitionKey);
        if (e.actorUserId !== undefined && !(await isMember(e.actorUserId))) fail('actor_not_member', e.key);
        if (problems.length > before) continue;
        const id = uuidv5(HISTORY_NS, `run|${ws}|${run.id}|${e.key}`);
        const actorKind = e.actorUserId === undefined ? 'system' : 'user';
        const actor = e.actorUserId ?? token.systemUserId;
        const existing = (
          await sql<{ same: boolean }>`
            select (created_at = ${e.at}::timestamptz and to_state_id is not distinct from ${to!}::uuid and from_state_id is not distinct from ${from}::uuid
                    and transition_key is not distinct from ${e.transitionKey ?? null} and actor_id is not distinct from ${actor}::uuid and actor_kind is not distinct from ${actorKind}) as same
            from public.run_history where workspace_id = ${ws}::uuid and id = ${id}::uuid and run_id = ${run.id}::uuid`.execute(tx)
        ).rows[0];
        if (existing) {
          if (existing.same) unchanged++;
          else fail('history_conflict', e.key);
          continue;
        }
        writes.push({
          kind: 'run',
          id,
          insert: async () =>
            (
              await sql`
                insert into public.run_history (workspace_id, id, run_id, kind, from_state_id, to_state_id, transition_key, actor_kind, actor_id, note, created_at)
                values (${ws}::uuid, ${id}::uuid, ${run.id}::uuid, 'migrated', ${from}::uuid, ${to!}::uuid, ${e.transitionKey ?? null}, ${actorKind}, ${actor}::uuid, ${note}, ${e.at}::timestamptz)
                on conflict (workspace_id, id) do nothing returning id`.execute(tx)
            ).rows.length,
        });
      }
      // the path ends where the adoption put the run (a partial history is fine, a path that ends elsewhere is not)
      const lastEntry = item.entries[item.entries.length - 1]!;
      if (problems.length === before && lastEntry.toStateKey !== run.state_key) fail('path_mismatch', lastEntry.key, `the run is at "${run.state_key}"`);
      pending.push(...writes);
    }

    // ---- rows
    const seenRows = new Set<string>();
    for (const [index, item] of (req.rows ?? []).entries()) {
      const fail = (reason: HistoryReason, entry?: string, detail?: string): void => void problems.push({ section: 'rows', index, reason, ...(entry ? { entry } : {}), ...(detail ? { detail } : {}) });
      if (seenRows.has(item.rowId)) {
        fail('duplicate_target', undefined, 'the same row appears twice in one request');
        continue;
      }
      seenRows.add(item.rowId);
      const row = createdAt.has(item.rowId.toLowerCase()) ? { created_at: createdAt.get(item.rowId.toLowerCase())! } : undefined;
      if (!row) {
        fail('row_not_found');
        continue;
      }
      const hist = rowHistory.get(item.rowId.toLowerCase()) ?? { total: 0, other: 0 };
      if (hist.total === 0 || hist.other > 0) {
        fail('not_migrated_row');
        continue;
      }
      const created = new Date(row.created_at).getTime();
      const keys = new Set<string>();
      let last = -Infinity;
      const before = problems.length;
      const writes: Pending[] = [];
      for (const e of item.entries) {
        if (keys.has(e.key)) fail('duplicate_entry_key', e.key);
        keys.add(e.key);
        const at = new Date(e.at);
        if (Number.isNaN(at.getTime()) || at.getTime() < 0 || at.getTime() > now) fail('bad_at', e.key, 'must be a past instant no earlier than 1970');
        else if (at.getTime() < created) fail('at_before_start', e.key, 'earlier than the row was created');
        else if (at.getTime() < last) fail('out_of_order', e.key);
        last = Math.max(last, at.getTime());
        if (e.actorUserId !== undefined && !(await isMember(e.actorUserId))) fail('actor_not_member', e.key);
        const changes: { column: string; old: unknown; new: unknown }[] = [];
        for (const [column, c] of Object.entries(e.changes)) {
          const col = table.columnsByKey.get(column);
          if (!col) {
            fail('unknown_column', e.key, column);
            continue;
          }
          if (col.isSystem) {
            fail('system_column', e.key, column);
            continue;
          }
          const o = c.from === undefined || c.from === null ? { ok: true as const, value: null } : validateCell(col, c.from);
          const n = c.to === undefined || c.to === null ? { ok: true as const, value: null } : validateCell(col, c.to);
          if (!o.ok || !n.ok) {
            fail('invalid_value', e.key, column);
            continue;
          }
          changes.push({ column, old: o.value, new: n.value });
        }
        if (problems.length > before) continue;
        const id = uuidv5(HISTORY_NS, `row|${ws}|${table.table.id}|${item.rowId}|${e.key}`);
        const actor = e.actorUserId ?? token.systemUserId;
        const json = JSON.stringify(changes);
        const existing = (
          await sql<{ same: boolean }>`
            select (created_at = ${e.at}::timestamptz and changes = ${json}::jsonb and actor_id is not distinct from ${actor}::uuid and migration_batch_id is not null) as same
            from public.row_history where workspace_id = ${ws}::uuid and id = ${id}::uuid and row_id = ${item.rowId}::uuid`.execute(tx)
        ).rows[0];
        if (existing) {
          if (existing.same) unchanged++;
          else fail('history_conflict', e.key);
          continue;
        }
        writes.push({
          kind: 'row',
          id,
          insert: async () =>
            (
              await sql`
                insert into public.row_history (workspace_id, id, table_id, row_id, changes, origin, actor_id, created_at, migration_batch_id)
                values (${ws}::uuid, ${id}::uuid, ${table.table.id}::uuid, ${item.rowId}::uuid, ${json}::jsonb, 'migration', ${actor}::uuid, ${e.at}::timestamptz, ${batch.id}::uuid)
                on conflict (workspace_id, id) do nothing returning id`.execute(tx)
            ).rows.length,
        });
      }
      pending.push(...writes);
    }

    if (problems.length > 0) {
      const code = problems.every((p) => CONFLICTS.has(p.reason)) ? 'conflict' : 'invalid_values';
      throw new PlatformError(code, 'Some history cannot be imported; nothing was written', { items: problems });
    }
    for (const p of pending) {
      if ((await p.insert()) > 0) inserted++;
      else unchanged++; // a racing retry of the same entry won the insert
    }
    return { inserted, unchanged };
  }
}
