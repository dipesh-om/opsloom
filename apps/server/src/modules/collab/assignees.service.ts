import { Injectable, Logger } from '@nestjs/common';
import { type AssigneeDTO, isUuid, opsRowLink, type ResolvedAccess, type RowOrigin, type SetAssigneesRequest, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isVisible } from '../../common/access/column-levels';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { RealtimeService } from '../realtime/realtime.service';
import { toRowDTO } from '../rows/row-mapper';
import { CollabActivity } from './collab-activity';
import { FollowersService } from './followers.service';
import { NotificationsService } from './notifications.service';
import { RowContext, rowLabel } from './row-context';
import { lockedAccessFor } from '../rows/row-lock-hidden';
import { tableRef } from '../tables/ddl/physical';

const MAX_ASSIGNEES = 50;

const TS = (col: string) => sql.raw(`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

interface AssigneeRow {
  userId: string;
  statusColumnId: string | null;
  assignedBy: string | null;
  assignedAt: string;
}

/** What `replace` did: the new list, whether anything changed, and the notification ids to flush after commit. */
export interface AssigneesResult {
  assignees: AssigneeDTO[];
  changed: boolean;
  notificationIds: string[];
}

const invalid = (message: string, path: string): PlatformError => new PlatformError('validation_failed', message, { issues: [{ path: [path], message }] });

/**
 * Track P Task 6: row-level (`status_column_id` null) and per-status-column assignee lists. A list is replaced per scope
 * in one transaction; the scope is serialized by a transaction-level advisory lock on the row, so two concurrent
 * replaces neither duplicate rows nor write a history entry whose `old` is not the previous entry's `new`.
 *
 * `replace` never flushes and returns the created notification ids: the HTTP path flushes them after commit; `set`
 * (D, job path) needs no flush: `NotificationsService.create` registered the push with N's `afterCommit`, so the announcement follows the job transaction's commit and is dropped on rollback.
 *
 * Access is the caller's job (`t:assign` through `RowContext` on the HTTP path; D's engine writes are not user-gated).
 * Suspended assignees keep their rows (K's `require_assignee` ignores them); only an id being ADDED must be active.
 */
@Injectable()
export class AssigneesService {
  readonly #logger = new Logger(AssigneesService.name);

  constructor(
    private readonly db: DbService,
    private readonly rowContext: RowContext,
    private readonly followers: FollowersService,
    private readonly activity: CollabActivity,
    private readonly notifications: NotificationsService,
    private readonly access: AccessService,
    private readonly realtime: RealtimeService,
  ) {}

  /** `PUT /v1/tables/:id/rows/:rowId/assignees`. */
  async put(ctx: TenantContext, tableId: string, rowId: string, req: SetAssigneesRequest): Promise<AssigneeDTO[]> {
    const res = await this.db.withTenant(ctx, async (tx) => {
      // assertRow: 404 for non-readers before forbidden / row_scope, then the input is looked at.
      const { table, access } = await this.rowContext.load(tx, ctx, tableId, rowId, 'assign');
      this.assertScopeVisible(table, access, req.statusColumnId ?? null);
      return this.replace(tx, ctx, table, rowId, req.statusColumnId ?? null, req.userIds, 'ui');
    });
    if (res.changed) {
      // Best effort: the write already committed, so a failed push must not turn the request into a 500.
      try {
        await this.notifications.flush(res.notificationIds);
      } catch (err) {
        this.#logger.warn(`notification push failed: ${err instanceof Error ? err.message : 'unknown error'}`.slice(0, 200));
      }
      try {
        await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, rowId, 'updated', this.db.lastCommitLsn());
      } catch (err) {
        this.#logger.warn(`row-changed push failed: ${err instanceof Error ? err.message : 'unknown error'}`.slice(0, 200));
      }
    }
    return res.assignees.filter((a) => a.statusColumnId === (req.statusColumnId?.toLowerCase() ?? null));
  }

  /** D's `update_row` emitter / post-action mapping (02 §3). The realtime push is registered by `NotificationsService.create` (after the commit); callers must not flush. */
  async set(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string, statusColumnId: string | null, userIds: string[], origin: RowOrigin): Promise<AssigneeDTO[]> {
    const res = await this.replace(tx, ctx, table, rowId, statusColumnId, userIds, origin);
    return res.assignees;
  }

  /** A's `RowDetailDTO.assignees`: every scope of the row, oldest first. */
  async list(tx: Transaction<DB>, ws: string, tableId: string, rowId: string): Promise<AssigneeDTO[]> {
    const r = await sql<AssigneeRow>`
      select user_id as "userId", status_column_id as "statusColumnId", assigned_by as "assignedBy", ${TS('assigned_at')} as "assignedAt"
      from public.row_assignees where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = ${rowId}::uuid
      order by assigned_at, user_id`.execute(tx);
    return r.rows;
  }

  /** The list of one scope, sorted by user id (the shape recorded in `row_history`). */
  private async scopeIds(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, statusColumnId: string | null): Promise<string[]> {
    const r = await sql<{ user_id: string }>`
      select user_id from public.row_assignees
      where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = ${rowId}::uuid and status_column_id is not distinct from ${statusColumnId}::uuid
      order by user_id`.execute(tx);
    return r.rows.map((x) => x.user_id);
  }

  async replace(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rawRowId: string, statusColumnId: string | null, rawIds: string[], origin: RowOrigin): Promise<AssigneesResult> {
    const rowId = rawRowId.toLowerCase();
    const ws = ctx.workspaceId;
    const tableId = table.table.id;
    if (!isUuid(rowId)) throw new PlatformError('not_found', 'Not found');
    const scope = this.checkScope(table, statusColumnId);
    const wanted = this.checkIds(rawIds);

    // Serialize this row: read the old list only after the lock (a later statement sees the other transaction's commit).
    await sql`select pg_advisory_xact_lock(hashtextextended(${`row_assignees:${ws}:${rowId}`}, 0))`.execute(tx);
    const { rel, guard } = tableRef(table);
    const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx)).rows[0];
    if (!rec) throw new PlatformError('not_found', 'Not found');

    const old = await this.scopeIds(tx, ws, tableId, rowId, scope);
    const added = wanted.filter((u) => !old.includes(u));
    const removed = old.filter((u) => !wanted.includes(u));
    if (added.length === 0 && removed.length === 0) return { assignees: await this.list(tx, ws, tableId, rowId), changed: false, notificationIds: [] };

    // Only users being ADDED must be active (a suspended assignee already on the list may be resubmitted and stays).
    await this.checkActive(tx, ws, added);
    const actorId = ctx.actor.userId ?? null;
    if (removed.length > 0) {
      await sql`
        delete from public.row_assignees
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = ${rowId}::uuid and status_column_id is not distinct from ${scope}::uuid and user_id = any(${removed}::uuid[])`.execute(tx);
    }
    if (added.length > 0) {
      await sql`
        insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id, assigned_by)
        select ${ws}::uuid, ${tableId}::uuid, ${rowId}::uuid, ${scope}::uuid, u, ${actorId}::uuid from unnest(${added}::uuid[]) u
        on conflict (workspace_id, table_id, row_id, status_column_id, user_id) do nothing`.execute(tx);
    }
    const now = [...old.filter((u) => !removed.includes(u)), ...added].sort();
    await this.writeHistory(tx, ctx, table, rowId, scope, old, now, origin);
    const notificationIds = await this.notifyAdded(tx, ctx, table, rowId, rec, added);
    return { assignees: await this.list(tx, ws, tableId, rowId), changed: true, notificationIds };
  }

  /** A status column hidden from the caller is refused exactly like an unknown one (never revealed). */
  private assertScopeVisible(table: TableMeta, access: ResolvedAccess, statusColumnId: string | null): void {
    if (typeof statusColumnId !== 'string') return;
    const id = statusColumnId.toLowerCase();
    const col = [...table.columnsByKey.values()].find((c) => c.id === id);
    if (col && !isVisible(access.columns, col.key)) throw invalid('statusColumnId must be a status column of this table', 'statusColumnId');
  }

  /** The status column must be one of this table's workflow-bound columns; the id is never echoed back. */
  private checkScope(table: TableMeta, statusColumnId: string | null): string | null {
    if (statusColumnId === null) return null;
    if (typeof statusColumnId !== 'string' || !isUuid(statusColumnId)) throw invalid('statusColumnId must be a status column of this table', 'statusColumnId');
    const id = statusColumnId.toLowerCase();
    if (!table.table.workflows.some((w) => w.statusColumnId === id)) throw invalid('statusColumnId must be a status column of this table', 'statusColumnId');
    return id;
  }

  /** At most 50 well-formed ids (the malformed ones are never echoed), lower-cased and de-duplicated. */
  private checkIds(raw: string[]): string[] {
    if (!Array.isArray(raw)) throw invalid('userIds must be a list', 'userIds');
    if (raw.length > MAX_ASSIGNEES) throw invalid(`At most ${MAX_ASSIGNEES} assignees per scope`, 'userIds');
    if (!raw.every((u) => typeof u === 'string' && isUuid(u))) throw invalid('userIds must be user ids', 'userIds');
    return [...new Set(raw.map((u) => u.toLowerCase()))].sort();
  }

  private async checkActive(tx: Transaction<DB>, ws: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const r = await sql<{ user_id: string }>`
      select user_id from public.workspace_members where workspace_id = ${ws}::uuid and status = 'active' and user_id = any(${ids}::uuid[])`.execute(tx);
    const active = new Set(r.rows.map((x) => x.user_id));
    const bad = ids.filter((u) => !active.has(u));
    if (bad.length > 0) throw new PlatformError('not_active_member', 'Assigned users must be active members', { userIds: bad });
  }

  /**
   * `{column: "_assignees" | "_assignees:<status column key>", old, new}` into the table A's row trigger writes. Origin
   * follows the caller; `actor_id`/`run_id`/`sync_run_id` come from the transaction settings (`wb.actor`, `wb.run_id`,
   * `wb.sync_run_id`) as A's trigger reads them, the acting user standing in when no setting was made (HTTP path).
   * `created_at` is `clock_timestamp()` (after the row lock), not the transaction's `now()`, so two concurrent replaces
   * sort in the order they actually applied and the entries chain (`old` = the previous entry's `new`).
   * The row version is not touched: assignees are not cells.
   */
  private async writeHistory(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string, scope: string | null, oldIds: string[], newIds: string[], origin: RowOrigin): Promise<void> {
    const key = scope === null ? null : [...table.columnsByKey.values()].find((c) => c.id === scope)?.key ?? null;
    const column = key === null ? '_assignees' : `_assignees:${key}`;
    const changes = JSON.stringify([{ column, old: oldIds, new: newIds }]);
    await sql`
      insert into public.row_history (workspace_id, table_id, row_id, changes, origin, actor_id, run_id, sync_run_id, created_at)
      values (${ctx.workspaceId}::uuid, ${table.table.id}::uuid, ${rowId}::uuid, ${changes}::jsonb, ${origin},
              coalesce(nullif(current_setting('wb.actor', true), '')::uuid, ${ctx.actor.userId ?? null}::uuid),
              nullif(current_setting('wb.run_id', true), '')::uuid, nullif(current_setting('wb.sync_run_id', true), '')::uuid, clock_timestamp())`.execute(tx);
  }

  /** `assignment` for each newly added user other than the actor who can read the row (label from THEIR access); they follow. */
  private async notifyAdded(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string, rec: Record<string, unknown>, added: string[]): Promise<string[]> {
    const ws = ctx.workspaceId;
    const actorId = ctx.actor.userId ?? null;
    const out: string[] = [];
    for (const userId of added) {
      if (userId === actorId) continue;
      try {
        const access: ResolvedAccess = await this.access.accessFor(ws, { userId }, table.table.id);
        const shown = await lockedAccessFor(tx, table, rec, access, { kind: 'user' }); // the recipient's own view: a state lock hides the title too
        const label = rowLabel(table, toRowDTO(table, rec, shown), shown);
        await sql`savepoint wb_assign`.execute(tx);
        let created: string[] = [];
        try {
          created = await this.notifications.create(tx, ws, {
            userIds: [userId],
            kind: 'assignment',
            title: `You were assigned to ${label}`,
            body: null,
            link: opsRowLink(ws, table.table.id, rowId, 'activity'),
            tableId: table.table.id,
            rowId,
            excludeUserId: actorId,
            access: new Map([[userId, access]]),
          });
          if (created.length > 0) await this.followers.follow(tx, ws, table.table.id, rowId, userId, 'assignee');
        } catch (err) {
          await sql`rollback to savepoint wb_assign`.execute(tx);
          throw err;
        } finally {
          await sql`release savepoint wb_assign`.execute(tx);
        }
        out.push(...created);
      } catch (err) {
        this.#logger.warn(`assignment notice for ${userId} skipped: ${(err as Error).message}`);
      }
    }
    return out;
  }
}
