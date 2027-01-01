import { Injectable, Logger } from '@nestjs/common';
import { isUuid, opsRowLink, type ResolvedAccess, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { isVisible } from '../../common/access/column-levels';
import { AccessService } from '../access/access.service';
import { toRowDTO } from '../rows/row-mapper';
import { TableCatalog } from '../tables/table-catalog';
import { FollowersService } from './followers.service';
import { NotificationsService } from './notifications.service';
import { rowLabel } from './row-context';
import { lockedAccessFor } from '../rows/row-lock-hidden';
import { tableRef } from '../tables/ddl/physical';

export interface ActivityEvent {
  kind: 'comment' | 'note' | 'transition' | 'attachment' | 'action_failed';
  actorId: string | null;
  /** A fixed text, or one built from the recipient's own access (so hidden values can be left out per follower). */
  summary: string | ((access: ResolvedAccess) => string);
  tab: 'comments' | 'notes' | 'activity' | 'attachments';
  /** Followers who are told by another notification of the same event (e.g. a mention) and get no activity one. */
  excludeUserIds?: readonly string[];
}

const MAX_MESSAGE = 120;

/** Whitespace collapsed, cut at `max` code points (never in the middle of a surrogate pair). */
function clip(text: string, max: number): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

/**
 * Track P Task 3: turns row events into one batched `activity` notification per follower.
 *
 * Labels: `NotificationsService.create` stores one title for all recipients of a call, and a row label may include the
 * title column's value, which a recipient may not be allowed to read. So `notifyFollowers` makes one `create()` call
 * per follower, with the label computed from that follower's own access (`rowLabel` drops a hidden title). The
 * `create()` reader filter still decides whether the follower gets anything at all.
 *
 * `notifyFollowers` returns `string[]` (the notification ids, for the caller's `flush`); the plan's signature returns
 * `void`. This is a deliberate deviation so HTTP callers can announce after commit.
 *
 * Access: `accessFor` runs once per follower; `create()` receives the result through `NotificationInput.access`.
 * Each follower's `create()` runs in a savepoint, so a SQL error drops only that follower and leaves the caller's
 * transaction usable.
 *
 * Realtime: HTTP callers (Task 4+) pass the ids returned by `notifyFollowers` to `NotificationsService.flush` after
 * their `withTenant` resolved (optional: `NotificationsService.create` already registers the push with `afterCommit`).
 * `onTransition` / `onActionFailed` are the job/listener side; D must not flush.
 */
@Injectable()
export class CollabActivity {
  readonly #logger = new Logger(CollabActivity.name);

  constructor(
    private readonly followers: FollowersService,
    private readonly notifications: NotificationsService,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
  ) {}

  /** Returns the ids of the notifications created or refreshed (for the caller's `flush` after commit). */
  async notifyFollowers(tx: Transaction<DB>, ctx: { workspaceId: string }, table: TableMeta, rowId: string, evt: ActivityEvent): Promise<string[]> {
    const ws = ctx.workspaceId;
    const followerIds = (await this.followers.followerIds(tx, ws, table.table.id, rowId)).filter((u) => u !== evt.actorId && !evt.excludeUserIds?.includes(u));
    if (followerIds.length === 0) return [];
    const { rel, guard } = tableRef(table);
    const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx)).rows[0];
    if (!rec) return [];
    const ids: string[] = [];
    for (const userId of followerIds) {
      try {
        const access: ResolvedAccess = await this.access.accessFor(ws, { userId }, table.table.id);
        const shown = await lockedAccessFor(tx, table, rec, access, { kind: 'user' }); // the recipient's own view: a state lock hides the title too
        const label = rowLabel(table, toRowDTO(table, rec, shown), shown);
        const summary = typeof evt.summary === 'function' ? evt.summary(access) : evt.summary;
        await sql`savepoint wb_notif_follower`.execute(tx);
        let created: string[];
        try {
          created = await this.notifications.create(tx, ws, {
            userIds: [userId],
            kind: 'activity',
            title: `${summary} on ${label}`,
            body: null,
            link: opsRowLink(ws, table.table.id, rowId, evt.tab),
            tableId: table.table.id,
            rowId,
            excludeUserId: evt.actorId,
            batch: true,
            access: new Map([[userId, access]]),
          });
        } catch (err) {
          await sql`rollback to savepoint wb_notif_follower`.execute(tx);
          throw err;
        } finally {
          await sql`release savepoint wb_notif_follower`.execute(tx);
        }
        ids.push(...created);
      } catch (err) {
        // a follower whose access cannot be computed, or whose notification write fails (rolled back to a savepoint),
        // gets nothing; the triggering write must not fail
        this.#logger.warn(`follower ${userId} skipped: ${(err as Error).message}`);
      }
    }
    return ids;
  }

  /**
   * D, after a committed transition: `"<actor>: <from> → <to> (<transition name>)"`.
   * Deviation from the plan's summary, only for a recipient who cannot see the workflow's status column (the from/to
   * states are that column's values): that follower gets `"<actor> changed the status (<transition name>)"`. The
   * transition name is workflow metadata, not column data, so it stays.
   */
  async onTransition(
    tx: Transaction<DB>,
    ws: string,
    evt: { tableId: string; rowId: string; runId: string; actorId: string | null; fromState: string | null; toState: string; transitionName: string },
  ): Promise<void> {
    const table = await this.loadOrNull(tx, ws, evt.tableId);
    if (!table) return;
    const actor = await this.actorName(tx, evt.actorId);
    const statusKeys = table.table.workflows
      .map((w) => [...table.columnsByKey.values()].find((c) => c.id === w.statusColumnId)?.key)
      .filter((k): k is string => k !== undefined);
    const summary = (access: ResolvedAccess): string =>
      statusKeys.some((k) => !isVisible(access.columns, k))
        ? `${actor} changed the status (${evt.transitionName})`
        : `${actor}: ${evt.fromState ?? 'start'} → ${evt.toState} (${evt.transitionName})`;
    await this.notifyFollowers(tx, { workspaceId: ws }, table, evt.rowId, { kind: 'transition', actorId: evt.actorId, summary, tab: 'activity' });
  }

  /**
   * D, final post-action failure: `"Action failed: <message ≤ 120 code points>"` (whitespace normalised). The message
   * goes to every follower as is, so D must pass a user-safe message (no row values, no internals).
   */
  async onActionFailed(tx: Transaction<DB>, ws: string, evt: { tableId: string; rowId: string; runId: string; actionId: string; message: string }): Promise<void> {
    const table = await this.loadOrNull(tx, ws, evt.tableId);
    if (!table) return;
    const summary = `Action failed: ${clip(evt.message, MAX_MESSAGE)}`;
    await this.notifyFollowers(tx, { workspaceId: ws }, table, evt.rowId, { kind: 'action_failed', actorId: null, summary, tab: 'activity' });
  }

  /** The table's meta, or null when it is gone (a listener or job may run after the table was deleted; retrying cannot help). */
  private async loadOrNull(tx: Transaction<DB>, ws: string, tableId: string): Promise<TableMeta | null> {
    try {
      return await this.catalog.load(tx, tableId, { workspaceId: ws });
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'not_found') return null;
      throw err;
    }
  }

  /**
   * @deprecated Compatibility shim, does nothing: `NotificationsService.create` registers the realtime push itself
   * (one `afterCommit` callback per transaction), so job/listener callers need no extra call.
   */
  pushFromJob(_tx: Transaction<DB>, _ids: string[]): void {}

  /** Display name for summaries: profile full name, else email local part, else "Someone". */
  async actorName(tx: Transaction<DB>, userId: string | null): Promise<string> {
    if (!userId || !isUuid(userId)) return 'Someone';
    const r = await sql<{ full_name: string | null; email: string | null }>`select full_name, email from public.profiles where id = ${userId}::uuid`.execute(tx);
    const p = r.rows[0];
    return p?.full_name?.trim() || p?.email?.split('@')[0] || 'Someone';
  }
}
