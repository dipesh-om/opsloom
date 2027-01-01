import { Injectable, Logger } from '@nestjs/common';
import { type AttachmentDTO, type TableMeta, type AttachmentUploadUrlRequest, FILE_LIMITS, isMimeAllowed, isUuid, type RegisterAttachmentRequest, type SignedUploadDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { normalizeMime, StorageService } from '../../common/storage/storage.service';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { lockObjectPath } from '../rows/row-values';
import { RealtimeService } from '../realtime/realtime.service';
import { memberAuthOf } from '../workspace/permission.service';
import { isAdmin } from '../workspace/rbac';
import { assertRowFolder, attachmentPath, objectFileName } from './attachment-path';
import { CollabActivity } from './collab-activity';
import { NotificationsService } from './notifications.service';
import { RowContext } from './row-context';
import { tableRef } from '../tables/ddl/physical';

const BUCKET = 'table-files';
/** `safeName` caps at 120 characters; a stored file name that long may have lost its extension. */
const STORED_NAME_CAP = 120;
/** Signed download URLs live for 60 seconds (spec §2.7). */
export const DOWNLOAD_TTL_SECONDS = 60;

/** Control characters, line/paragraph separators, bidi overrides and isolates, BOM: never part of a file name. */
// Built from a string: a literal U+2028 in a regex literal would be a line break after transpiling.
const UNSAFE_NAME = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069\\ufeff]', 'u');

/** No lone surrogates (they cannot be stored as UTF-8): `encodeURIComponent` throws on them. */
function wellFormed(s: string): boolean {
  try {
    encodeURIComponent(s);
    return true;
  } catch {
    return false;
  }
}

interface AttachmentRow {
  id: string;
  tableId: string;
  rowId: string;
  path: string;
  name: string;
  size: string;
  mime: string | null;
  uploadedBy: string | null;
  createdAt: string;
}
const SELECT = sql.raw(`id, table_id as "tableId", row_id as "rowId", path, name, size::text as size, mime, uploaded_by as "uploadedBy", created_at::text as "createdAt"`);

const toDTO = (r: AttachmentRow): AttachmentDTO => ({ id: r.id, path: r.path, name: r.name, size: Number(r.size), mime: r.mime ?? '', uploadedBy: r.uploadedBy, createdAt: r.createdAt });

/**
 * Track P Task 5: row attachments (bucket `table-files`, path `<ws>/<table>/<row>/<uuidv7>-<safe name>`).
 *
 * Downloads are service-only (human decision 2026-09-28): no client reads `storage.objects`; a download goes through
 * `StorageService.signedDownloadUrl` after the row check. Storage calls never run inside a DB transaction: each
 * entry point checks access in one short transaction, talks to Storage, and (register) opens a second transaction for
 * the writes, which re-checks access. Order everywhere: view (404 for non-readers) before edit/uploader checks.
 *
 * Orphans: an upload-url that is never registered (or a register that is refused for a display-name mismatch) leaves
 * its object in Storage until the row or table purge. Task 8 must therefore remove the WHOLE row folder
 * (`<ws>/<table>/<row>/`), not only the paths that have a `row_attachments` row.
 */
@Injectable()
export class AttachmentsService {
  readonly #logger = new Logger(AttachmentsService.name);

  constructor(
    private readonly db: DbService,
    private readonly rowContext: RowContext,
    private readonly storage: StorageService,
    private readonly activity: CollabActivity,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
  ) {}

  async uploadUrl(ctx: TenantContext, tableId: string, rowId: string, req: AttachmentUploadUrlRequest): Promise<SignedUploadDTO> {
    await this.db.withTenant(ctx, (tx) => this.rowContext.load(tx, ctx, tableId, rowId, 'edit').then(() => undefined));
    const name = this.checkName(req.name);
    if (req.size > FILE_LIMITS.maxBytes) throw new PlatformError('file_too_large', `A file can be at most ${FILE_LIMITS.maxBytes} bytes`);
    if (!isMimeAllowed(req.mime, name)) throw new PlatformError('mime_not_allowed', 'This file type is not allowed');
    return this.storage.signedUploadUrl(BUCKET, attachmentPath(ctx.workspaceId, tableId, rowId, name), {
      maxBytes: FILE_LIMITS.maxBytes,
      mime: normalizeMime(req.mime),
    });
  }

  async register(ctx: TenantContext, tableId: string, rowId: string, req: RegisterAttachmentRequest): Promise<AttachmentDTO> {
    const ws = ctx.workspaceId;
    await this.db.withTenant(ctx, (tx) => this.rowContext.load(tx, ctx, tableId, rowId, 'edit').then(() => undefined));
    const name = this.checkName(req.name);
    const path = assertRowFolder(req.path, ws, tableId, rowId);
    // Duplicate check BEFORE anything touches Storage: an object that already has a row (live or soft-deleted) is not
    // this request's to judge or discard. The unique index on (workspace_id, path) settles concurrent registers.
    await this.db.withTenant(ctx, async (tx) => {
      const { table } = await this.rowContext.load(tx, ctx, tableId, rowId, 'edit');
      await this.assertUnregistered(tx, ws, path);
      await this.assertNotFileObject(tx, ws, table, rowId, path);
    });
    // The stored object is the truth; the declared size and MIME are ignored.
    const info = await this.storage.objectInfo(BUCKET, path);
    if (!info) throw new PlatformError('not_uploaded', 'The file has not been uploaded');
    // The object may have been uploaded by someone else, so only its OWN properties get it discarded: its size, and its
    // stored MIME against its stored file name (the name segment came from the service; a capped one lost its extension).
    const stored = objectFileName(path);
    const tooBig = info.size > FILE_LIMITS.maxBytes;
    const storedBad = stored.length < STORED_NAME_CAP && !isMimeAllowed(info.mime, stored);
    if (tooBig || storedBad) {
      await this.discard(path);
      throw tooBig ? new PlatformError('file_too_large', `A file can be at most ${FILE_LIMITS.maxBytes} bytes`) : new PlatformError('mime_not_allowed', 'This file type is not allowed');
    }
    // The client's display name is only a claim: a mismatch is a refusal that deletes nothing.
    if (!isMimeAllowed(info.mime, name)) throw new PlatformError('mime_not_allowed', 'This file type is not allowed');
    const userId = ctx.actor.userId!;
    const { dto, ids } = await this.db.withTenant(ctx, async (tx) => {
      const { table } = await this.rowContext.load(tx, ctx, tableId, rowId, 'edit');
      await this.assertUnregistered(tx, ws, path);
      await this.assertNotFileObject(tx, ws, table, rowId, path);
      const row = await sql<AttachmentRow>`
        insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, mime, uploaded_by)
        values (${ws}::uuid, ${tableId}::uuid, ${rowId}::uuid, ${path}, ${name}, ${info.size}, ${info.mime}, ${userId}::uuid)
        returning ${SELECT}`.execute(tx);
      const actor = await this.activity.actorName(tx, userId);
      const ids = await this.activity.notifyFollowers(tx, { workspaceId: ws }, table, rowId, {
        kind: 'attachment',
        actorId: userId,
        summary: `${actor} attached ${Array.from(name).slice(0, 80).join('')}`,
        tab: 'attachments',
      });
      return { dto: toDTO(row.rows[0]!), ids };
    }).catch((err: unknown) => {
      // A concurrent register won the unique (workspace_id, path) index.
      if (isPgError(err) && err.code === '23505') throw new PlatformError('conflict', 'This file is already attached');
      throw err;
    });
    await this.after(ctx, tableId, rowId, ids);
    return dto;
  }

  async downloadUrl(ctx: TenantContext, id: string): Promise<{ url: string; expiresAt: string }> {
    const a = await this.db.withTenant(ctx, async (tx) => {
      const found = await this.find(tx, ctx.workspaceId, id);
      await this.rowContext.load(tx, ctx, found.tableId, found.rowId, 'view');
      return found;
    });
    try {
      // Signing does not check the object exists. The object may be gone (purged, or never really there): the
      // attachment is unreachable, not a server fault. The signed response is an attachment under the display name.
      if ((await this.storage.objectInfo(BUCKET, a.path)) === null) throw new PlatformError('not_found', 'Not found');
      return await this.storage.signedDownloadUrl(BUCKET, a.path, DOWNLOAD_TTL_SECONDS, { downloadName: a.name });
    } catch (err) {
      if (err instanceof PlatformError) throw err;
      this.#logger.warn(`could not sign download for attachment ${id}: ${(err as Error).message}`);
      throw new PlatformError('not_found', 'Not found');
    }
  }

  async remove(ctx: TenantContext, id: string): Promise<void> {
    const userId = ctx.actor.userId!;
    const done = await this.db.withTenant(ctx, async (tx) => {
      const a = await this.find(tx, ctx.workspaceId, id, true);
      await this.rowContext.load(tx, ctx, a.tableId, a.rowId, 'view'); // non-readers get 404 before any uploader/admin check
      const auth = memberAuthOf(ctx);
      if (!(auth && isAdmin(auth))) {
        if (a.uploadedBy !== userId) throw new PlatformError('not_uploader', 'Only the uploader or an admin can delete this');
        try {
          await this.rowContext.load(tx, ctx, a.tableId, a.rowId, 'edit');
        } catch (err) {
          if (err instanceof PlatformError && (err.code === 'forbidden' || err.code === 'row_scope')) throw new PlatformError('not_uploader', 'Only the uploader while they can edit this row, or an admin, can delete this');
          throw err;
        }
      }
      // The object stays in Storage until the row is purged (Task 8).
      await sql`update public.row_attachments set deleted_at = now() where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx);
      return { tableId: a.tableId, rowId: a.rowId };
    });
    await this.after(ctx, done.tableId, done.rowId, []);
  }

  /** One row per object, live or soft-deleted: the row (not the client) owns the path. */
  private async assertUnregistered(tx: Transaction<DB>, ws: string, path: string): Promise<void> {
    const dup = await sql`select 1 from public.row_attachments where workspace_id = ${ws}::uuid and path = ${path} limit 1`.execute(tx);
    if (dup.rows.length > 0) throw new PlatformError('conflict', 'This file is already attached');
  }

  /**
   * Attachments and file columns share bucket `table-files` and one path shape, so an object that belongs to a file column
   * must never become an attachment (every row reader could then download it through `/attachments/:id/download-url`,
   * bypassing the column-visibility check). Refused (409 `conflict`) when the path (a) is referenced by any file cell or photo checklist photo of this
   * row, live or in a deleted column (a server-side scan of the row's own record, so no hidden value reaches a client), or
   * (b) was issued by A's file-column upload-url (`row_file_uploads`), even before any cell references it.
   * Race-safety: a transaction-scoped advisory lock on the path (`lockObjectPath`, also taken by A's file-cell validation
   * in `row-values.ts`) serializes this check against a concurrent cell write of the same path; the loser sees the winner.
   */
  private async assertNotFileObject(tx: Transaction<DB>, ws: string, table: TableMeta, rowId: string, path: string): Promise<void> {
    await lockObjectPath(tx, ws, [path]);
    const { rel, guard } = tableRef(table);
    const hit = await sql<{ ok: boolean }>`
      select (
        exists (select 1 from public.row_file_uploads where workspace_id = ${ws}::uuid and path = ${path})
        or exists (
          select 1 from ${rel} t, jsonb_each(to_jsonb(t)) c, jsonb_array_elements(case when jsonb_typeof(c.value) = 'array' then c.value else '[]'::jsonb end) el
          where t.id = ${rowId}::uuid and jsonb_typeof(el) = 'object' and el->>'path' = ${path}
        )
        or exists (
          -- photo checklist cells: shots.<id>.photos[*].path
          select 1 from ${rel} t
          where t.id = ${rowId}::uuid and jsonb_path_exists(to_jsonb(t), '$.*.shots.*.photos[*] ? (@.path == $p)'::jsonpath, jsonb_build_object('p', ${path}::text))
        )
      ) as ok
      where ${guard}`.execute(tx);
    if (hit.rows[0]?.ok) throw new PlatformError('conflict', 'This file belongs to a file column and cannot be attached');
  }

  private async find(tx: Transaction<DB>, ws: string, id: string, lock = false): Promise<AttachmentRow> {
    if (!isUuid(id)) throw new PlatformError('not_found', 'Not found');
    const r = await sql<AttachmentRow>`
      select ${SELECT} from public.row_attachments
      where workspace_id = ${ws}::uuid and id = ${id}::uuid and deleted_at is null ${lock ? sql`for update` : sql``}`.execute(tx);
    if (!r.rows[0]) throw new PlatformError('not_found', 'Not found');
    return r.rows[0];
  }

  /** Trimmed, 1..255 code points, well-formed, no NUL/control/bidi characters (Postgres text cannot hold NUL). */
  private checkName(raw: string): string {
    const name = raw.trim();
    const issue = (message: string): PlatformError => new PlatformError('validation_failed', message, { issues: [{ path: ['name'], message }] });
    if (name === '') throw issue('name is required');
    if (!wellFormed(name) || UNSAFE_NAME.test(name)) throw issue('name contains characters that are not allowed');
    if (Array.from(name).length > FILE_LIMITS.maxName) throw issue(`name can be at most ${FILE_LIMITS.maxName} characters`);
    return name;
  }

  /** Removes a refused object; a Storage failure is logged, the client still gets the refusal it earned. */
  private async discard(path: string): Promise<void> {
    try {
      await this.storage.remove(BUCKET, [path]);
    } catch (err) {
      this.#logger.warn(`could not remove refused object ${path}: ${(err as Error).message}`);
    }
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
