import { Injectable, Logger } from '@nestjs/common';
import { type CommentDTO, type CreateCommentRequest, isUuid, opsRowLink, type ResolvedAccess, type TableMeta, type UpdateCommentRequest } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { toRowDTO } from '../rows/row-mapper';
import { RealtimeService } from '../realtime/realtime.service';
import { memberAuthOf, PermissionService } from '../workspace/permission.service';
import { isAdmin } from '../workspace/rbac';
import { CollabActivity } from './collab-activity';
import { FollowersService } from './followers.service';
import { NotificationsService } from './notifications.service';
import { RowContext, rowLabel } from './row-context';
import { lockedAccessFor } from '../rows/row-lock-hidden';
import { tableRef } from '../tables/ddl/physical';

const MAX_BODY = 20_000;
const MAX_TITLE = 200;
const MAX_MENTIONS = 50;
const MENTION_BODY = 200;
/** Space and every zero-width character the plan names (U+200B-U+200D, U+FEFF), at either end. */
const EDGE = /^[\s​-‍﻿]+|[\s​-‍﻿]+$/gu;

/** Trims whitespace and zero-width characters (U+200B-U+200D, U+FEFF) from both ends. */
export function normalizeBody(body: string): string {
  return body.replace(EDGE, '');
}

/** Length in code points (`[...s].length` without the array): 20,000 emoji are 20,000, not 40,000. */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n += 1;
  return n;
}

const clip = (s: string, max: number): string => Array.from(s).slice(0, max).join('');

interface CommentRow {
  id: string;
  tableId: string;
  rowId: string;
  authorId: string | null;
  kind: 'comment' | 'note';
  title: string | null;
  body: string;
  mentions: string[];
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

const TS = (col: string) => sql.raw(`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
const SELECT = sql`
  id, table_id as "tableId", row_id as "rowId", author_id as "authorId", kind, title, body, mentions::text[] as mentions,
  ${TS('created_at')} as "createdAt", ${TS('edited_at')} as "editedAt", ${TS('deleted_at')} as "deletedAt"`;

const toDTO = (r: CommentRow): CommentDTO => ({
  id: r.id,
  tableId: r.tableId,
  rowId: r.rowId,
  authorId: r.authorId,
  kind: r.kind,
  title: r.title,
  body: r.body,
  mentions: r.mentions,
  createdAt: r.createdAt,
  editedAt: r.editedAt,
  deleted: r.deletedAt !== null,
});

/**
 * Track P Task 4: comments and internal notes. Every write is one `withTenant` transaction (comment row, followers,
 * notifications); after it resolves the notification ids are flushed and the row change is announced.
 *
 * Mention notifications are recipient-independent only in the sense the service doc asks for: the label is computed per
 * mentioned user from that user's own access (a hidden title column is left out), one `create()` per reader with the
 * `access` map so `create` does not look the access up again.
 */
@Injectable()
export class CommentsService {
  readonly #logger = new Logger(CommentsService.name);

  constructor(
    private readonly db: DbService,
    private readonly rowContext: RowContext,
    private readonly followers: FollowersService,
    private readonly activity: CollabActivity,
    private readonly notifications: NotificationsService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
    private readonly realtime: RealtimeService,
  ) {}

  async create(ctx: TenantContext, tableId: string, rowId: string, req: CreateCommentRequest): Promise<CommentDTO> {
    const authorId = ctx.actor.userId!;
    const { dto, ids } = await this.db.withTenant(ctx, async (tx) => {
      const { table } = await this.rowContext.load(tx, ctx, tableId, rowId, 'comment');
      const body = this.checkBody(req.body);
      const title = req.kind === 'note' ? this.checkTitle(req.title) : null;
      const mentions = await this.checkMentions(tx, ctx.workspaceId, req.mentions);
      const row = await sql<CommentRow>`
        insert into public.row_comments (workspace_id, table_id, row_id, author_id, kind, title, body, mentions)
        values (${ctx.workspaceId}::uuid, ${tableId}::uuid, ${rowId}::uuid, ${authorId}::uuid, ${req.kind}, ${title}, ${body}, ${mentions}::uuid[])
        returning ${SELECT}`.execute(tx);
      const comment = toDTO(row.rows[0]!);
      const ids = await this.announce(tx, ctx, table, rowId, comment, mentions);
      return { dto: comment, ids };
    });
    await this.after(ctx, tableId, rowId, ids);
    return dto;
  }

  async update(ctx: TenantContext, commentId: string, req: UpdateCommentRequest): Promise<CommentDTO> {
    const userId = ctx.actor.userId!;
    const { dto, ids, tableId, rowId, noop } = await this.db.withTenant(ctx, async (tx) => {
      const old = await this.lock(tx, ctx.workspaceId, commentId);
      // Order: lock -> view (404 for non-readers, so nothing about the comment leaks) -> author -> t:comment.
      await this.rowContext.load(tx, ctx, old.tableId, old.rowId, 'view');
      if (old.authorId !== userId) throw new PlatformError('not_author', 'Only the author can edit this');
      const { table } = await this.rowContext.load(tx, ctx, old.tableId, old.rowId, 'comment');
      const body = req.body === undefined ? old.body : this.checkBody(req.body);
      // v2 parity: an empty (or blank) title keeps the old one; only a non-empty title replaces it. The request type
      // cannot tell null from '' apart, so a title can be set but not cleared through an edit.
      const newTitle = old.kind === 'note' && req.title !== undefined ? this.checkTitle(req.title) : null;
      const title = newTitle ?? old.title;
      const mentions = req.mentions === undefined ? old.mentions : await this.checkMentions(tx, ctx.workspaceId, req.mentions);
      if (body === old.body && title === old.title && mentions.length === old.mentions.length && mentions.every((m, i) => m === old.mentions[i])) {
        return { dto: toDTO(old), ids: [] as string[], tableId: old.tableId, rowId: old.rowId, noop: true };
      }
      const added = mentions.filter((m) => !old.mentions.includes(m));
      const row = await sql<CommentRow>`
        update public.row_comments set body = ${body}, title = ${title}, mentions = ${mentions}::uuid[], edited_at = now()
        where workspace_id = ${ctx.workspaceId}::uuid and id = ${commentId}::uuid
        returning ${SELECT}`.execute(tx);
      const comment = toDTO(row.rows[0]!);
      const ids = (await this.notifyMentions(tx, ctx, table, old.rowId, comment, added)).ids;
      return { dto: comment, ids, tableId: old.tableId, rowId: old.rowId, noop: false };
    });
    if (!noop) await this.after(ctx, tableId, rowId, ids);
    return dto;
  }

  async remove(ctx: TenantContext, commentId: string): Promise<void> {
    const userId = ctx.actor.userId!;
    const done = await this.db.withTenant(ctx, async (tx) => {
      const c = await this.lock(tx, ctx.workspaceId, commentId);
      await this.rowContext.load(tx, ctx, c.tableId, c.rowId, 'view'); // non-readers (author included) get 404 before the author/admin check
      const auth = memberAuthOf(ctx);
      if (c.authorId !== userId && !(auth && isAdmin(auth))) throw new PlatformError('not_author', 'Only the author or an admin can delete this');
      await sql`update public.row_comments set deleted_at = now() where workspace_id = ${ctx.workspaceId}::uuid and id = ${commentId}::uuid`.execute(tx);
      return { tableId: c.tableId, rowId: c.rowId };
    });
    await this.after(ctx, done.tableId, done.rowId, []);
  }

  /** Unpaginated by spec (02-interfaces §3: the whole thread, newest first). */
  async list(ctx: TenantContext, tableId: string, rowId: string, kind?: 'comment' | 'note'): Promise<CommentDTO[]> {
    const userId = ctx.actor.userId!;
    return this.db.withTenant(ctx, async (tx) => {
      await this.rowContext.load(tx, ctx, tableId, rowId, 'view');
      const monitor = (await this.permissions.permissionsIn(tx, ctx)).includes('monitor_runs');
      const rows = await sql<CommentRow>`
        select ${SELECT} from public.row_comments
        where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid and row_id = ${rowId}::uuid
          and (${kind ?? null}::text is null or kind = ${kind ?? null})
          and (deleted_at is null or ${monitor} or author_id = ${userId}::uuid)
        order by created_at desc, id desc`.execute(tx);
      return rows.rows.map(toDTO);
    });
  }

  private async lock(tx: Transaction<DB>, ws: string, id: string): Promise<CommentRow> {
    const r = await sql<CommentRow>`
      select ${SELECT} from public.row_comments
      where workspace_id = ${ws}::uuid and id = ${id}::uuid and deleted_at is null for update`.execute(tx);
    if (!r.rows[0]) throw new PlatformError('not_found', 'Not found');
    return r.rows[0];
  }

  /** Postgres text cannot hold U+0000 (22021 -> 500), so reject it up front as a normal validation error. */
  private rejectNul(raw: string, field: string): void {
    if (raw.includes('\u0000')) throw new PlatformError('validation_failed', `${field} cannot contain a NUL character`, { issues: [{ path: [field], message: 'NUL is not allowed' }] });
  }

  private checkBody(raw: string): string {
    this.rejectNul(raw, 'body');
    const body = normalizeBody(raw);
    if (body === '') throw new PlatformError('empty_body', 'A comment cannot be empty');
    if (codePointLength(body) > MAX_BODY) throw new PlatformError('too_long', `A comment can be at most ${MAX_BODY} characters`);
    return body;
  }

  private checkTitle(raw: string | undefined): string | null {
    this.rejectNul(raw ?? '', 'title');
    const title = normalizeBody(raw ?? '');
    if (title === '') return null;
    if (codePointLength(title) > MAX_TITLE) throw new PlatformError('too_long', `A title can be at most ${MAX_TITLE} characters`);
    return title;
  }

  /** De-duplicated (first occurrence wins); every id must be an active member, else `not_active_member {userIds}`. */
  private async checkMentions(tx: Transaction<DB>, ws: string, raw: string[]): Promise<string[]> {
    if (raw.length > MAX_MENTIONS) {
      throw new PlatformError('validation_failed', `At most ${MAX_MENTIONS} mentions per request`, { issues: [{ path: ['mentions'], message: `at most ${MAX_MENTIONS}` }] });
    }
    // Reject non-UUIDs without echoing them back; only well-formed ids reach `not_active_member.userIds`.
    if (!raw.every(isUuid)) throw new PlatformError('validation_failed', 'Mentions must be user ids', { issues: [{ path: ['mentions'], message: 'must be UUIDs' }] });
    const ids = [...new Set(raw.map((m) => m.toLowerCase()))];
    const valid = ids;
    const active = new Set<string>();
    if (valid.length > 0) {
      const r = await sql<{ user_id: string }>`
        select user_id from public.workspace_members
        where workspace_id = ${ws}::uuid and status = 'active' and user_id = any(${valid}::uuid[])`.execute(tx);
      for (const m of r.rows) active.add(m.user_id);
    }
    const bad = ids.filter((m) => !active.has(m));
    if (bad.length > 0) throw new PlatformError('not_active_member', 'Mentioned users must be active members', { userIds: bad });
    return ids;
  }

  /** New comment/note: the author follows, followers are told, then mentions (who also follow). */
  private async announce(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string, c: CommentDTO, mentions: string[]): Promise<string[]> {
    const ws = ctx.workspaceId;
    const authorId = c.authorId!;
    await this.followers.follow(tx, ws, table.table.id, rowId, authorId, 'author');
    const actor = await this.activity.actorName(tx, authorId);
    // Mentions first: only users who really got a mention notification are left out of the activity one.
    const m = await this.notifyMentions(tx, ctx, table, rowId, c, mentions);
    const ids = await this.activity.notifyFollowers(tx, { workspaceId: ws }, table, rowId, {
      kind: c.kind,
      actorId: authorId,
      summary: c.kind === 'note' ? `${actor} added a note` : `${actor} commented`,
      tab: c.kind === 'note' ? 'notes' : 'comments',
      excludeUserIds: m.notified,
    });
    return [...m.ids, ...ids];
  }

  /** One `mention` notification per mentioned reader other than the author; those who got one follow the row. */
  private async notifyMentions(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string, c: CommentDTO, mentioned: string[]): Promise<{ ids: string[]; notified: string[] }> {
    const ws = ctx.workspaceId;
    const targets = mentioned.filter((u) => u !== c.authorId);
    if (targets.length === 0) return { ids: [], notified: [] };
    const { rel, guard } = tableRef(table);
    const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx)).rows[0];
    if (!rec) return { ids: [], notified: [] };
    const author = await this.activity.actorName(tx, c.authorId);
    const body = clip(c.body, MENTION_BODY);
    const ids: string[] = [];
    const notified: string[] = [];
    for (const userId of targets) {
      try {
        const access: ResolvedAccess = await this.access.accessFor(ws, { userId }, table.table.id);
        const shown = await lockedAccessFor(tx, table, rec, access, { kind: 'user' }); // the recipient's own view: a state lock hides the title too
        const label = rowLabel(table, toRowDTO(table, rec, shown), shown);
        await sql`savepoint wb_mention`.execute(tx);
        let created: string[] = [];
        try {
          created = await this.notifications.create(tx, ws, {
            userIds: [userId],
            kind: 'mention',
            title: `${author} mentioned you on ${label}`,
            body,
            link: opsRowLink(ws, table.table.id, rowId, c.kind === 'note' ? 'notes' : 'comments'),
            tableId: table.table.id,
            rowId,
            excludeUserId: c.authorId,
            access: new Map([[userId, access]]),
          });
          // Inside the savepoint: a failure here rolls back with the notification and cannot abort the transaction.
          if (created.length > 0) await this.followers.follow(tx, ws, table.table.id, rowId, userId, 'mention');
        } catch (err) {
          await sql`rollback to savepoint wb_mention`.execute(tx);
          throw err;
        } finally {
          await sql`release savepoint wb_mention`.execute(tx);
        }
        ids.push(...created);
        if (created.length > 0) notified.push(userId);
      } catch (err) {
        this.#logger.warn(`mention of ${userId} skipped: ${(err as Error).message}`);
      }
    }
    return { ids, notified };
  }

  private async after(ctx: TenantContext, tableId: string, rowId: string, ids: string[]): Promise<void> {
    // Best effort: the write already committed, so a failed push must not turn the request into a 500.
    try {
      await this.notifications.flush(ids);
    } catch (err) {
      this.#logger.warn(`notification push failed: ${err instanceof Error ? err.message : 'unknown error'}`.slice(0, 200));
    }
    try {
      await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, rowId, 'updated', this.db.lastCommitLsn());
    } catch (err) {
      this.#logger.warn(`row-changed push failed: ${err instanceof Error ? err.message : 'unknown error'}`.slice(0, 200));
    }
  }
}
