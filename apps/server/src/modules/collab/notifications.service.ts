import { Injectable, Logger } from '@nestjs/common';
import { decodeCursor, encodeCursor, isUuid, type LedgerQuery, type NotificationDTO, type NotificationKind, type Page, type ResolvedAccess, type SortSpec, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { Actor, TenantContext } from '../../common/request-context';
import { getRequestContext, tryGetRequestContext } from '../../common/request-context';
import { afterCommit } from '../../db/after-commit';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { RealtimeService } from '../realtime/realtime.service';
import { TableCatalog } from '../tables/table-catalog';

/** 02-interfaces.md §3 CollabModule (in-process). */
export interface NotificationInput {
  userIds: string[];
  kind: NotificationKind;
  title: string;
  body: string | null;
  /** `opsRowLink` / `opsRunLink` (workspace id), or another app path. */
  link: string;
  tableId?: string;
  rowId?: string;
  runId?: string;
  excludeUserId?: string | null;
  /** Followers: one unread `activity` notification per row per user per 5 minutes (updated, not duplicated). */
  batch?: boolean;
  /**
   * Optional precomputed `accessFor` results by user id (for the recipients the caller already resolved). `create` reuses
   * an entry instead of computing that user's access again; users without an entry are resolved as usual.
   */
  access?: ReadonlyMap<string, ResolvedAccess>;
}

const BATCH_WINDOW = sql`interval '5 minutes'`;
const INBOX_SORT: SortSpec = { column: 'created_at', dir: 'desc' };
const DEFAULT_LIMIT = 50;
const CREATED_AT_TEXT = sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ISO_US_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** Announcements whose transaction never committed are forgotten after this long. */
const PENDING_TTL_MS = 10 * 60_000;

interface Pending {
  ws: string;
  userId: string;
  at: number;
  /** Creations not yet flushed: a batched id shared by two transactions is announced once per flush. */
  count: number;
}

function decodeInboxCursor(before: string): { at: string; id: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, INBOX_SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !ISO_US_RE.test(c.value) || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { at: c.value, id: c.id };
}

const userIdOf = (actor: Actor): string => {
  if (actor.kind !== 'user' || !actor.userId) throw new PlatformError('forbidden', 'A signed-in user is required');
  return actor.userId;
};

/**
 * Track P Task 2. `create` is the one notification writer (D, E, K, P call it instead of inserting): it keeps active
 * members only and, for a row notification, only the users who may `view` that row (K's `accessFor` + `rowMatches`
 * at creation time). The inbox endpoints read/mark/delete the caller's own rows.
 *
 * Caller contract:
 * - One title/body is stored for every recipient, so callers must pass recipient-independent text: the row's display
 *   id (`rowLabel` with no per-user values), never column values a recipient might not be allowed to read.
 * - The recipient filter checks the row `view` action only. A notification with `tableId` but no `rowId` is not
 *   access-filtered at all (the caller vouches for its recipients).
 * - `flush(ids)` is at-most-once and in-memory: an announcement lost to a crash between commit and flush is not
 *   replayed (the inbox endpoint is the source of truth). HTTP callers flush after `withTenant` has resolved.
 * - `create` and `createInvitation` register the realtime push themselves: each call registers ONE `afterCommit`
 *   callback carrying its own ids (a rolled-back listener savepoint drops only its callbacks); `flush` deduplicates
 *   through the pending counts, so each id is announced once after the commit. This holds
 *   for every caller (jobs, EventBus listeners, HTTP inside `withTenant`); nothing is announced when the transaction,
 *   or a listener's savepoint, rolls back. Callers must NOT call `flush` inside a job's `handle` (not committed yet).
 * - HTTP callers may still `flush(ids)` after `withTenant` resolved: pending entries are consumed once, so this is
 *   harmless. It is the only push for a transaction without `afterCommit` support (a non-`DbService` tx, or one that
 *   already finished): `create` then logs a warning and the notification stays inbox-only until flushed.
 */
@Injectable()
export class NotificationsService {
  readonly #logger = new Logger(NotificationsService.name);
  readonly #pending = new Map<string, Pending>();
  /** Ids created per transaction: a batched id created twice by one transaction counts once in the pending count. */
  readonly #byTx = new WeakMap<object, Set<string>>();

  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * Inserts (or, with `batch`, updates) one notification per eligible recipient inside `tx`; returns their ids.
   * The `user:<id>` announcement is queued and registered with `afterCommit(tx)` (one callback per call), so it
   * is sent once after the commit for every caller and never on rollback; see the class comment.
   */
  async create(tx: Transaction<DB>, ws: string, input: NotificationInput): Promise<string[]> {
    let candidates = [...new Set(input.userIds)].filter((u) => isUuid(u) && u !== input.excludeUserId);
    if (candidates.length === 0) return [];
    const members = await sql<{ user_id: string }>`
      select user_id from public.workspace_members
      where workspace_id = ${ws}::uuid and status = 'active' and user_id = any(${candidates}::uuid[])
      order by user_id`.execute(tx);
    candidates = members.rows.map((r) => r.user_id);

    let recipients = candidates;
    if (input.rowId !== undefined && candidates.length > 0) {
      if (!input.tableId) throw new PlatformError('internal', 'A row notification needs tableId');
      recipients = await this.readers(tx, ws, input.tableId, input.rowId, candidates, input.access);
    }
    if (recipients.length === 0) return [];

    const ids: string[] = [];
    for (const userId of recipients) {
      const id = input.batch && input.rowId ? await this.batchInto(tx, ws, userId, input) : undefined;
      ids.push(id ?? (await this.insert(tx, ws, userId, input)));
    }
    this.#track(tx, ws, ids, recipients);
    return ids;
  }

  /**
   * The in-app notification for an invitee who is not a member yet (Track K's `InvitationsService`, which resolved the
   * account from the invited email). Written only while invitation `invitationId` is still pending (not accepted, not
   * revoked) in `ws`; otherwise `[]`. `create({ kind: 'invitation' })` for a non-member stays `[]` like any kind.
   */
  async createInvitation(tx: Transaction<DB>, ws: string, invitationId: string, userId: string, text: { title: string; body: string; link: string }): Promise<string[]> {
    if (!isUuid(userId) || !isUuid(invitationId)) return [];
    const pending = await sql`
      select 1 from public.workspace_invitations
      where workspace_id = ${ws}::uuid and id = ${invitationId}::uuid and accepted_at is null and revoked_at is null`.execute(tx);
    if (pending.rows.length === 0) return [];
    const id = await this.insert(tx, ws, userId, { userIds: [userId], kind: 'invitation', ...text });
    this.#track(tx, ws, [id], [userId]);
    return [id];
  }

  #track(tx: Transaction<DB>, ws: string, ids: string[], recipients: string[]): void {
    this.#prune();
    if (ids.length === 0) return;
    const now = Date.now();
    let mine = this.#byTx.get(tx);
    if (!mine) {
      mine = new Set();
      this.#byTx.set(tx, mine);
    }
    ids.forEach((id, i) => {
      const prev = this.#pending.get(id);
      // A batched id created twice by the same transaction is one creation for the flush count.
      const again = mine.has(id);
      mine.add(id);
      this.#pending.set(id, { ws, userId: recipients[i]!, at: now, count: again && prev ? prev.count : (prev?.count ?? 0) + 1 });
    });
    // One callback per call, carrying this call's ids: a listener savepoint that rolls back drops only its own
    // callbacks, so a later create in the same transaction still registers. flush() dedups through the pending counts.
    const mine2 = [...new Set(ids)];
    let registered = false;
    try {
      registered = afterCommit(tx, () => this.flush(mine2));
    } catch (err) {
      this.#logger.warn(`realtime push skipped, notifications stay inbox-only: ${err instanceof Error ? err.message : 'unknown error'}`.slice(0, 200));
      return;
    }
    if (!registered) this.#logger.warn('realtime push skipped, notifications stay inbox-only: the transaction has no afterCommit support');
  }

  /**
   * Sends the queued `user:<id>` announcements (id only) for exactly `ids`; other callers' pending entries are left
   * alone. A notification is announced when its row exists and is unread. A row that was never committed is missing
   * and is dropped, so a flush cannot announce a ghost. A batched update that rolled back leaves the old committed
   * unread row, which may be announced again: the payload is the id alone, so that leaks nothing. A batched id shared
   * by overlapping transactions is counted per creation, so each commit's flush announces it.
   */
  async flush(ids: string[]): Promise<void> {
    this.#prune();
    const take = new Map<string, Pending>();
    for (const id of new Set(ids)) {
      const p = this.#pending.get(id);
      if (!p) continue;
      if (p.count > 1) p.count -= 1;
      else this.#pending.delete(id);
      take.set(id, p);
    }
    const byWs = new Map<string, string[]>();
    for (const [id, p] of take) byWs.set(p.ws, [...(byWs.get(p.ws) ?? []), id]);
    const requestId = tryGetRequestContext()?.requestId ?? 'notifications-flush';
    const lsn = this.db.lastCommitLsn();
    const sends: Promise<void>[] = [];
    for (const [ws, wsIds] of byWs) {
      const live = await this.db.withWorker(ws, requestId, async (tx) => {
        const r = await sql<{ id: string }>`
          select id from public.notifications where workspace_id = ${ws}::uuid and read_at is null and id = any(${wsIds}::uuid[])`.execute(tx);
        return new Set(r.rows.map((row) => row.id));
      });
      for (const id of wsIds) if (live.has(id)) sends.push(this.realtime.notifyUser(ws, take.get(id)!.userId, id, lsn));
    }
    await Promise.all(sends);
  }

  #prune(): void {
    const now = Date.now();
    for (const [id, p] of this.#pending) if (now - p.at > PENDING_TTL_MS) this.#pending.delete(id);
  }

  /**
   * Users of `candidates` (each already an active member) who may view the row. Access is computed once per
   * (workspace, user, table) within this call; a candidate whose access cannot be computed, or whose `rowMatches`
   * probe fails (it runs in a savepoint of `tx`), is dropped rather than aborting the caller's transaction. K exposes no transaction-bound `accessFor`, so each lookup borrows a worker
   * connection while `tx` is held; they run one at a time to keep that to a single extra connection.
   */
  private async readers(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, candidates: string[], known?: ReadonlyMap<string, ResolvedAccess>): Promise<string[]> {
    if (!isUuid(tableId) || !isUuid(rowId)) return [];
    let table: TableMeta;
    try {
      table = await this.catalog.load(tx, tableId, { workspaceId: ws });
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'not_found') return [];
      throw err;
    }
    const cache = new Map<string, ResolvedAccess>();
    const out: string[] = [];
    for (const userId of candidates) {
      try {
        const key = `${ws}:${userId}:${tableId}`;
        let access = known?.get(userId) ?? cache.get(key);
        if (!access) {
          access = await this.access.accessFor(ws, { userId }, tableId);
          cache.set(key, access);
        }
        if (await this.matches(tx, access, table, rowId)) out.push(userId);
      } catch (err) {
        this.#logger.warn(`notification recipient ${userId} dropped: ${(err as Error).message}`);
      }
    }
    return out;
  }

  /** `rowMatches` on the caller's `tx` inside a savepoint, so a SQL error rolls back only this probe. */
  private async matches(tx: Transaction<DB>, access: ResolvedAccess, table: TableMeta, rowId: string): Promise<boolean> {
    await sql`savepoint wb_notif_row`.execute(tx);
    try {
      const ok = await this.access.rowMatches(tx, access, table, rowId, 'view');
      await sql`release savepoint wb_notif_row`.execute(tx);
      return ok;
    } catch (err) {
      await sql`rollback to savepoint wb_notif_row`.execute(tx);
      await sql`release savepoint wb_notif_row`.execute(tx);
      throw err;
    }
  }

  private async insert(tx: Transaction<DB>, ws: string, userId: string, input: NotificationInput): Promise<string> {
    const row = await tx
      .insertInto('notifications')
      .values({
        workspace_id: ws,
        user_id: userId,
        kind: input.kind,
        title: input.title,
        body: input.body,
        link: input.link,
        table_id: input.tableId ?? null,
        row_id: input.rowId ?? null,
        run_id: input.runId ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** The user's unread `activity` notification for the row created in the last 5 minutes, refreshed in place. */
  private async batchInto(tx: Transaction<DB>, ws: string, userId: string, input: NotificationInput): Promise<string | undefined> {
    // Two concurrent events for the same (user, row) must agree on one notification.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`notif:${ws}:${userId}:${input.rowId!.toLowerCase()}`}, 0))`.execute(tx);
    const r = await sql<{ id: string }>`
      update public.notifications set title = ${input.title}, body = ${input.body}, link = ${input.link}
      where workspace_id = ${ws}::uuid and read_at is null and created_at > now() - ${BATCH_WINDOW} and id = (
        select id from public.notifications
        where workspace_id = ${ws}::uuid and user_id = ${userId}::uuid and row_id = ${input.rowId!}::uuid
          and table_id is not distinct from ${input.tableId ?? null}::uuid
          and kind = 'activity' and read_at is null and created_at > now() - ${BATCH_WINDOW}
        order by created_at desc, id desc limit 1)
      returning id`.execute(tx);
    return r.rows[0]?.id;
  }

  /** `GET /v1/workspaces/:ws/notifications`: the caller's own, newest first, keyset on `(created_at, id)`. */
  async list(ctx: TenantContext, q: LedgerQuery): Promise<Page<NotificationDTO>> {
    const userId = userIdOf(ctx.actor);
    const limit = q.limit ?? DEFAULT_LIMIT;
    const cursor = q.before ? decodeInboxCursor(q.before) : null;
    const where = [sql`workspace_id = ${ctx.workspaceId}::uuid`, sql`user_id = ${userId}::uuid`];
    if (cursor) where.push(sql`(created_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
    const rows = await this.db.withTenantRead(ctx, async (tx) => {
      const r = await sql<NotificationDTO>`
        select id, kind, title, body, link, table_id as "tableId", row_id as "rowId", run_id as "runId",
               to_char(read_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "readAt", ${CREATED_AT_TEXT} as "createdAt"
        from public.notifications
        where ${sql.join(where, sql` and `)}
        order by created_at desc, id desc
        limit ${limit + 1}`.execute(tx);
      return r.rows;
    });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const nextCursor = rows.length > limit && last ? encodeCursor({ value: last.createdAt, id: last.id, sort: INBOX_SORT }) : null;
    return { items, nextCursor };
  }

  /** `POST /v1/notifications/read`: own rows only (foreign ids are ignored), in every workspace the caller belongs to (RLS). */
  async markRead(actor: Actor, req: { ids?: string[]; all?: boolean }): Promise<void> {
    const userId = userIdOf(actor);
    const ids = (req.ids ?? []).filter(isUuid);
    if (!req.all && ids.length === 0) return;
    await this.db.withUser(actor, getRequestContext().requestId, async (tx) => {
      if (req.all) {
        await sql`update public.notifications set read_at = now() where user_id = ${userId}::uuid and read_at is null`.execute(tx);
      } else {
        await sql`
          update public.notifications set read_at = now()
          where user_id = ${userId}::uuid and read_at is null and id = any(${ids}::uuid[])`.execute(tx);
      }
    });
  }

  /** `DELETE /v1/notifications/:id`: own only; anyone else's (or an unknown id) is `not_found`. */
  async remove(ctx: TenantContext, id: string): Promise<void> {
    const userId = userIdOf(ctx.actor);
    const gone = await this.db.withTenant(ctx, async (tx) => {
      const r = await sql`
        delete from public.notifications
        where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid and user_id = ${userId}::uuid
        returning id`.execute(tx);
      return r.rows.length > 0;
    });
    if (!gone) throw new PlatformError('not_found', 'Not found');
  }
}
