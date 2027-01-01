import { heldFiles } from './held-files';
import { ModuleRef } from '@nestjs/core';
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import {
  type BulkResult,
  BulkResultSchema,
  BulkUpdateRowsRequestSchema,
  type BulkUpdateRowsRequest,
  type CreateRowRequest,
  CreateRowRequestSchema,
  FILE_LIMITS,
  type FileRef,
  type FileUploadUrlRequest,
  FileAttachRequestSchema,
  type FileAttachRequest,
  FileRefSchema,
  FileUploadUrlRequestSchema,
  isMimeAllowed,
  isPhotoMime,
  isUuid,
  type RowDetailDTO,
  type LegacyRowQuery,
  LegacyRowQuerySchema,
  RelatedRowsQuerySchema,
  RelatedRowsResultSchema,
  RelatedViewQuerySchema,
  RelatedViewResultSchema,
  RelatedViewsResultSchema,
  type RelatedViewQuery,
  type RelatedViewResult,
  type RelatedViewsResult,
  type RelatedRowsQuery,
  type RelatedRowsResult,
  RowDetailDTOSchema,
  type RowDTO,
  RowDTOSchema,
  type RowIdsRequest,
  RowIdsRequestSchema,
  type RowOrigin,
  type SignedUploadDTO,
  SignedUploadDTOSchema,
  type UpdateRowRequest,
  UpdateRowRequestSchema,
} from '@wb/types';
import { sql } from 'kysely';
import { z } from 'zod';
import { tableRef } from '../tables/ddl/physical';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { UPLOAD_LINK_CAP } from '../../common/storage/storage-common';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { assertWritable } from '../../common/access/column-guard';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { JobsService } from '../jobs/jobs.service';
import { PlatformError } from '../../common/errors';
import { normalizeMime, StorageService, tableFilePath } from '../../common/storage/storage.service';
import { DbService } from '../../db/db.service';
import { RetryLaterError } from '../jobs/retry-later.error';
import { RealtimeService } from '../realtime/realtime.service';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { Idempotent } from '../idempotency/idempotent.decorator';
import { TableCatalog } from '../tables/table-catalog';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { FormsService } from '../forms/forms.service';
import { RelatedRowsService } from './related-rows.service';
import { RowDetailService } from './row-detail.service';
import { RowsService } from './rows.service';
import { FileAttachService } from './file-attach.service';
import { rowSatisfiesPredicate } from './row-queries';
import { isRowFilePath, isUuidV7 } from './row-file-path';
import { RowEvents } from './row-events';
import { RowWriter } from './row-writer';

const FILE_DOWNLOAD_TTL_SECONDS = 60;
const FileDownloadUrlSchema = z.object({ url: z.string(), expiresAt: z.string() });
const FileDownloadQuerySchema = z.strictObject({ column: z.string().min(1), path: z.string().min(1).max(1024) });

/**
 * 02-interfaces.md §3 RowsModule (Task 13; replaces Task 11's minimal surface — GET row detail, bulk PATCH,
 * archive/restore, table events and realtime, `ROW_CREATE_HOOK`, the real `x-wb-client` → `origin` mapping).
 *
 * Realtime (`RealtimeService.notifyRowChanged`) is always called AFTER the write transaction (`db.withTenant`) has
 * resolved — never from inside it: a failed
 * notify must never roll back a committed write, and a rolled-back write must never notify at all.
 */
@Controller('v1')
export class RowsController {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly writer: RowWriter,
    private readonly rowDetail: RowDetailService,
    private readonly relatedRows: RelatedRowsService,
    private readonly rowsService: RowsService,
    private readonly realtime: RealtimeService,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
    private readonly storage: StorageService,
    private readonly events: RowEvents,
    private readonly capacity: JobsService,
    private readonly idempotency: IdempotencyService,
    private readonly moduleRef: ModuleRef,
    private readonly fileAttach: FileAttachService,
  ) {}

  /**
   * Track O Task 11: the `formVersionId` path. `FormsService` is resolved lazily (`ModuleRef`, non-strict) because
   * Rows -> Forms -> Functions -> Rows would be a module import cycle.
   */
  private get forms(): FormsService {
    return this.moduleRef.get(FormsService, { strict: false });
  }

  /**
   * GET /v1/tables/:id/rows/by-legacy-id?source=&id=: `t:view` → RowDetailDTO of the row an old system's row became (CE-M4). It reads
   * the row exactly like `GET .../rows/:rowId` (view scope, hidden and masked columns), so a row the reader cannot see is `not_found`,
   * the same as an unknown legacy id: the lookup never confirms that a legacy id exists.
   */
  @Get('tables/:id/rows/by-legacy-id')
  @Contract({ query: LegacyRowQuerySchema, response: RowDetailDTOSchema })
  @TenantFrom('table', 'id')
  async getRowByLegacyId(@Param('id') tableId: string, @Query(new ZodValidationPipe(LegacyRowQuerySchema)) q: LegacyRowQuery): Promise<RowDetailDTO> {
    const ctx = tenantContext();
    const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    // Access first: without `t:view` the answer must not depend on whether the legacy id exists (legacy ids are guessable, REQ-1..n),
    // so it is the same not_found before the mapping query runs. A row hidden by view scope still takes the longer path
    // (RowDetailService.get) than an unknown id; its response body is identical.
    if (!(await this.rowAccess.effectiveAccess(ctx, tableId)).actions.includes('view')) throw new PlatformError('not_found', 'Not found');
    const hit = await this.db.withTenant(ctx, async (tx) =>
      (await sql<{ row_id: string }>`select row_id from public.migration_legacy_ids where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid and legacy_source = ${q.source} and legacy_id = ${q.id}`.execute(tx)).rows[0],
    );
    if (!hit) throw new PlatformError('not_found', 'Not found');
    return this.rowDetail.get(ctx, meta, hit.row_id);
  }

  /** GET /v1/tables/:id/rows/:rowId: `t:view` → RowDetailDTO; `not_found` */
  @Get('tables/:id/rows/:rowId')
  @Contract({ response: RowDetailDTOSchema })
  @TenantFrom('table', 'id')
  async getRow(@Param('id') tableId: string, @Param('rowId') rowId: string): Promise<RowDetailDTO> {
    const ctx = tenantContext();
    const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    return this.rowDetail.get(ctx, meta, rowId);
  }

  /** GET /v1/tables/:id/rows/:rowId/related?kind=link|field_history&key=&history=latest|all&cursor=&limit=: `t:view` + row scope → groups of related records, each as the reader sees them (CE-O6); `not_found` */
  @Get('tables/:id/rows/:rowId/related')
  @Contract({ query: RelatedRowsQuerySchema, response: RelatedRowsResultSchema })
  @TenantFrom('table', 'id')
  async related(@Param('id') tableId: string, @Param('rowId') rowId: string, @Query(new ZodValidationPipe(RelatedRowsQuerySchema)) q: RelatedRowsQuery): Promise<RelatedRowsResult> {
    const ctx = tenantContext();
    const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    return this.relatedRows.get(ctx, meta, rowId, q);
  }

  /** GET /v1/tables/:id/related-views: `t:view` → the configured related views this reader can use (CE-O6; config in `settings.relatedViews`) */
  @Get('tables/:id/related-views')
  @Contract({ response: RelatedViewsResultSchema })
  @TenantFrom('table', 'id')
  async relatedViews(@Param('id') tableId: string): Promise<RelatedViewsResult> {
    const ctx = tenantContext();
    const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    return this.relatedRows.listViews(ctx, meta);
  }

  /** GET /v1/tables/:id/rows/:rowId/related-views/:key?history=&groupValue=&cursor=&limit=: a configured view read as the acting user, same access as `related`; unknown or unreadable view `not_found` (CE-O6) */
  @Get('tables/:id/rows/:rowId/related-views/:key')
  @Contract({ query: RelatedViewQuerySchema, response: RelatedViewResultSchema })
  @TenantFrom('table', 'id')
  async relatedView(@Param('id') tableId: string, @Param('rowId') rowId: string, @Param('key') key: string, @Query(new ZodValidationPipe(RelatedViewQuerySchema)) q: RelatedViewQuery): Promise<RelatedViewResult> {
    const ctx = tenantContext();
    const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    return this.relatedRows.resolveView(ctx, meta, rowId, key, q);
  }

  /**
   * POST /v1/tables/:id/files/upload-url: `t:edit` (existing `rowId`) or `t:create` (a fresh, never-used uuidv7
   * `rowId` — files are always uploaded before the row that references them is created) → 201 SignedUploadDTO
   * (02-interfaces.md §3 Task 15). `columnId` must name a live `file` column of this table (`422 unknown_column`);
   * `size > FILE_LIMITS.maxBytes` → `413 file_too_large`; `name` longer than `FILE_LIMITS.maxName` → `422
   * validation_failed`; a blocked/mismatched MIME → `415 mime_not_allowed`; past the per-person upload-link cap (`UPLOAD_LINK_CAP`) → `429 rate_limited`. `FileUploadUrlRequestSchema` itself is
   * the frozen 02-interfaces.md §5 contract (`rowId: z.string()`, `name: z.string().min(1)`, no `.max()`) — the
   * `rowId`-is-a-uuid and `name`-length-≤-255 rules live here instead, not in `packages/types`. A malformed `rowId`
   * (not a uuid at all) is `404 not_found`, same as `RowsService.get`'s path-param convention: it can never address
   * a real row, so it is treated exactly like one that doesn't exist rather than distinguished as a format error.
   * The returned path is never itself written to a row — the write (`POST`/`PATCH .../rows`) still validates it
   * (`row-values.ts`'s file cell checks: same row folder, no `..`, resolves through `StorageService.objectInfo`).
   */
  @Post('tables/:id/files/upload-url')
  @RateLimit('upload-link', UPLOAD_LINK_CAP) // a per-person cap shared with the other two issuers (#969)
  @Contract({ body: FileUploadUrlRequestSchema, response: SignedUploadDTOSchema, status: 201 })
  @HttpCode(201)
  @TenantFrom('table', 'id')
  async uploadUrl(
    @Param('id') tableId: string,
    @Body(new ZodValidationPipe(FileUploadUrlRequestSchema)) body: FileUploadUrlRequest,
  ): Promise<SignedUploadDTO> {
    const ctx = tenantContext();
    return this.db.withTenant(ctx, async (tx) => {
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      if (meta.table.archivedAt !== null) throw new PlatformError('table_archived', 'This table is archived');

      const col = meta.table.columns.find((c) => c.id === body.columnId && (c.type === 'file' || c.type === 'photo_checklist'));
      if (!col) throw new PlatformError('unknown_column', 'columnId must be a live file or photo checklist column of this table', { columnId: body.columnId });
      if (body.size > FILE_LIMITS.maxBytes) {
        throw new PlatformError('file_too_large', 'This file is too large', { maxBytes: FILE_LIMITS.maxBytes });
      }
      if (body.name.length > FILE_LIMITS.maxName) {
        throw new PlatformError('validation_failed', 'name is too long', {
          issues: [{ path: ['name'], message: `name must be at most ${FILE_LIMITS.maxName} characters` }],
        });
      }
      // CE-O3: a photo checklist column takes photos only (png, jpeg, webp, heic, heif)
      if (!isMimeAllowed(body.mime, body.name) || (col.type === 'photo_checklist' && !isPhotoMime(body.mime, body.name))) {
        throw new PlatformError('mime_not_allowed', 'This file type is not allowed', { mime: body.mime });
      }
      // rowId must be a real uuid before it ever reaches a `::uuid` cast below (a malformed string would otherwise
      // fail as an uncaught SQL error, not a PlatformError) — treated as not_found, never validation_failed: see
      // the method doc.
      if (!isUuid(body.rowId)) throw new PlatformError('not_found', 'Not found');

      const access = await this.rowAccess.effectiveAccess(ctx, tableId);
      const { rel, guard } = tableRef(meta);
      // (no archived filter: an archived row is still an existing row)
      const existing = (await sql<{ id: string }>`select id from ${rel} where ${guard} and id = ${body.rowId}::uuid`.execute(tx)).rows[0];

      if (existing) {
        // (an archived row is still an existing row: it goes through the same checks, never the fresh-id branch)
        // Same order as RowWriter.write's step 4: table action → row view (not_found) → row edit (row_scope) → column level.
        if (!access.actions.includes('edit')) throw new PlatformError('forbidden', 'You cannot do that here');
        const visible = access.actions.includes('view') && (await rowSatisfiesPredicate(tx, meta, access.rowPredicate.view ?? null, body.rowId));
        if (!visible) throw new PlatformError('not_found', 'Not found');
        const editable = await rowSatisfiesPredicate(tx, meta, access.rowPredicate.edit ?? null, body.rowId);
        if (!editable) throw new PlatformError('row_scope', 'This row is outside your edit scope');
        assertWritable(access, [col.key]);
      } else {
        // A rowId that matches no live row must be a fresh uuidv7 (the id the caller will create the row with next),
        // never an arbitrary string used to probe for a row's existence — treated as not_found either way.
        if (!isUuidV7(body.rowId)) throw new PlatformError('not_found', 'Not found');
        if (!access.actions.includes('create')) throw new PlatformError('forbidden', 'You cannot do that here');
      }

      // Canonical (lower-case) ids, the same form the file cell check compares against (`row-values.ts`), whatever
      // case the caller used in the URL or body.
      const signed = await this.storage.signedUploadUrl('table-files', tableFilePath(meta.table.workspaceId, meta.table.id, body.rowId.toLowerCase(), body.name), {
        maxBytes: FILE_LIMITS.maxBytes,
        mime: normalizeMime(body.mime),
      });
      // (P Task 5, M2) Record the issued path: an attachment register refuses any path issued for a file column.
      await sql`insert into public.row_file_uploads (workspace_id, table_id, row_id, column_id, path)
        values (${meta.table.workspaceId}::uuid, ${meta.table.id}::uuid, ${body.rowId.toLowerCase()}::uuid, ${col.id}::uuid, ${signed.path})
        on conflict do nothing`.execute(tx);
      return signed;
    });
  }

  /**
   * POST /v1/tables/:id/files/attach: `t:edit` (existing target `rowId`) or `t:create` (a fresh uuidv7) → 201 FileRef, the COPY of a file
   * another cell of this workspace holds, placed in the target row's folder (CE-M5b, docs/architecture/design/ce-m5b-attach-existing-file.md). The
   * caller needs the target access `upload-url` needs and the read access `files/download-url` needs on the source; any refusal of the
   * source side is `404 not_found`. The ref is written to the cell by the ordinary row write.
   */
  @Post('tables/:id/files/attach')
  @RateLimit('file-attach', { capacity: 30, refillPerMinute: 30 }) // a call can copy up to 25 MB: one bucket per workspace
  @Contract({ body: FileAttachRequestSchema, response: FileRefSchema, status: 201 })
  @HttpCode(201)
  @TenantFrom('table', 'id')
  attachFile(@Param('id') tableId: string, @Body(new ZodValidationPipe(FileAttachRequestSchema)) body: FileAttachRequest) {
    return this.fileAttach.attach(tenantContext(), tableId, body);
  }

  /**
   * GET /v1/tables/:id/rows/:rowId/files/download-url?column=<columnId>&path=<path>: the same read access as
   * `GET .../rows/:rowId` (`t:view`, the row's view scope, and the column not hidden) → `{url, expiresAt}` (60 s).
   * `path` must be one of the files the STORED cell holds (never a caller-chosen object path); anything else, a
   * missing object included, is `404 not_found`.
   */
  @Get('tables/:id/rows/:rowId/files/download-url')
  @Contract({ response: FileDownloadUrlSchema })
  @TenantFrom('table', 'id')
  async fileDownloadUrl(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Query(new ZodValidationPipe(FileDownloadQuerySchema)) q: z.infer<typeof FileDownloadQuerySchema>,
  ): Promise<{ url: string; expiresAt: string }> {
    const ctx = tenantContext();
    const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    const col = meta.table.columns.find((c) => c.id === q.column && (c.type === 'file' || c.type === 'photo_checklist'));
    if (!col) throw new PlatformError('not_found', 'Not found');
    const row = await this.rowsService.get(ctx, meta, rowId); // not_found when the row is missing or outside the view scope
    const cell = row.values[col.key]; // absent when the column is hidden from this reader
    const held = heldFiles(cell).find((f) => f.path === q.path);
    if (!held || !isRowFilePath(held.path, ctx.workspaceId, tableId, rowId)) throw new PlatformError('not_found', 'Not found');
    try {
      if ((await this.storage.objectInfo('table-files', held.path)) === null) throw new PlatformError('not_found', 'Not found');
      return await this.storage.signedDownloadUrl('table-files', held.path, FILE_DOWNLOAD_TTL_SECONDS, { downloadName: held.name });
    } catch (e) {
      if (e instanceof PlatformError) throw e;
      // an object without a usable type / a legacy path the store refuses is "no such file", not a server error
      if (e instanceof Error && /malformed response|invalid object path/.test(e.message)) throw new PlatformError('not_found', 'Not found');
      throw e;
    }
  }

  /** POST /v1/tables/:id/rows: `t:create` → 201 RowDTO; `invalid_values`, `invalid_form`, `schema_changed`, `checks_failed` */
  @Post('tables/:id/rows')
  @Contract({ body: CreateRowRequestSchema, response: RowDTOSchema, status: 201 })
  @Idempotent('rows.create')
  @TenantFrom('table', 'id')
  async create(
    @Param('id') tableId: string,
    @Body(new ZodValidationPipe(CreateRowRequestSchema)) body: CreateRowRequest,
    @Headers('x-wb-client') client: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<RowDTO> {
    const ctx = tenantContext();
    const origin = originOf(client);
    if (body.formVersionId !== undefined) {
      const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
      const formRow = await this.forms.submitRowForm(ctx, meta, null, body.formVersionId, body.values, {
        id: body.id,
        origin,
        bind: (tx) => this.idempotency.bind(tx, ctx, idempotencyKey ?? null),
      });
      await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, formRow.id, 'created', this.db.lastCommitLsn());
      return formRow;
    }
    const row = await this.db.withTenant(ctx, async (tx) => {
      await this.idempotency.bind(tx, ctx, idempotencyKey ?? null); // (Rev 7 H6) first statement: same tx as the write
      const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      const written = await this.writer.write(tx, table, body.id ?? null, body.values, origin, ctx.actor, {});
      return written;
    });
    await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, row.id, 'created', this.db.lastCommitLsn());
    return row;
  }

  /** PATCH /v1/tables/:id/rows/:rowId: `t:edit` → RowDTO; `version_conflict`, `invalid_values`, `schema_changed`, `state_locked` */
  @Patch('tables/:id/rows/:rowId')
  @Contract({ body: UpdateRowRequestSchema, response: RowDTOSchema })
  @TenantFrom('table', 'id')
  async update(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Body(new ZodValidationPipe(UpdateRowRequestSchema)) body: UpdateRowRequest,
    @Headers('x-wb-client') client: string | undefined,
  ): Promise<RowDTO> {
    const ctx = tenantContext();
    const origin = originOf(client);
    if (body.formVersionId !== undefined) {
      const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
      const formRow = await this.forms.submitRowForm(ctx, meta, rowId, body.formVersionId, body.values, { expectedVersion: body.expectedVersion, origin });
      await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, formRow.id, 'updated', this.db.lastCommitLsn());
      return formRow;
    }
    const row = await this.db.withTenant(ctx, async (tx) => {
      const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      return this.writer.write(tx, table, rowId, body.values, origin, ctx.actor, { expectedVersion: body.expectedVersion });
    });
    await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, row.id, 'updated', this.db.lastCommitLsn());
    return row;
  }

  /** PATCH /v1/tables/:id/rows: `t:edit` → BulkResult (≤ 500 rows, `BulkUpdateRowsRequestSchema`); one transaction, each row in a savepoint */
  @Patch('tables/:id/rows')
  @Contract({ body: BulkUpdateRowsRequestSchema, response: BulkResultSchema })
  @Idempotent('rows.bulk_update')
  @TenantFrom('table', 'id')
  async bulkUpdate(
    @Param('id') tableId: string,
    @Body(new ZodValidationPipe(BulkUpdateRowsRequestSchema)) body: BulkUpdateRowsRequest,
    @Headers('x-wb-client') client: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<BulkResult> {
    const ctx = tenantContext();
    const origin = originOf(client);
    const result: BulkResult = { updated: [], failed: [] };
    await this.db.withTenant(ctx, async (tx) => {
      await this.idempotency.bind(tx, ctx, idempotencyKey ?? null); // (Rev 7 H6) first statement: same tx as every row write
      const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      // (Rev 7 H8) a table with row subscribers is about to enqueue `rows.upserted`: honour the workspace's queue pause.
      if (table.hasRowSubscribers) await this.assertCapacity(ctx.workspaceId);
      // `write` inserts when `id` names no live row (client-chosen create ids); a bulk *update* must not, so an
      // unknown or archived id fails as not_found here instead of creating a row. Only once `edit` is held: without it
      // every id is `forbidden` (write's first check), so the unknown/live split never becomes an existence oracle.
      const canEdit = (await this.rowAccess.effectiveAccess(ctx, table.table.id)).actions.includes('edit');
      const { rel, guard } = tableRef(table);
      const live = new Set(
        canEdit
          ? (await sql<{ id: string }>`select id from ${rel} where ${guard} and id = any(${body.rowIds}::uuid[]) and archived_at is null`.execute(tx)).rows.map((r) => r.id)
          : [],
      );
      for (const rowId of body.rowIds) {
        if (!canEdit) {
          result.failed.push({ rowId, code: 'forbidden', message: 'You cannot do that here' });
          continue;
        }
        if (!live.has(rowId.toLowerCase())) {
          result.failed.push({ rowId, code: 'not_found', message: 'Not found' });
          continue;
        }
        await sql`savepoint bulk_row`.execute(tx);
        try {
          await this.writer.write(tx, table, rowId, body.values, origin, ctx.actor, { events: 'page' });
          await sql`release savepoint bulk_row`.execute(tx);
          result.updated.push(rowId);
        } catch (err) {
          await sql`rollback to savepoint bulk_row`.execute(tx);
          const pe = err instanceof PlatformError ? err : new PlatformError('internal', 'Internal error');
          if ((pe.details as { reason?: string } | undefined)?.reason === 'config_locked') throw pe; // the whole call is refused, not reported row by row
          result.failed.push({ rowId, code: pe.code, message: pe.message });
        }
      }
      // one rows.upserted for the succeeded rows (skipped when none succeeded or there are no subscribers)
      await this.events.publishPage(tx, table, result.updated, { origin, actorId: ctx.actor.userId ?? null });
      return result; // (N) the pre-commit hook of `bind` stores this as the replayable response
    });
    for (const rowId of result.updated) await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, rowId, 'updated', this.db.lastCommitLsn());
    return result;
  }

  /** `JobsService.assertCapacity(ws, {producer: 'bulk'})`; N's `RetryLaterError` pause → 503 `queue_backpressure` + Retry-After. */
  private async assertCapacity(workspaceId: string): Promise<void> {
    try {
      await this.capacity.assertCapacity(workspaceId, { producer: 'bulk' });
    } catch (err) {
      if (!(err instanceof RetryLaterError)) throw err;
      throw new PlatformError('queue_backpressure', 'The job queue is full; retry later', { retryAfterSeconds: err.delaySeconds });
    }
  }

  /** POST /v1/tables/:id/rows/:rowId/archive: `t:delete` → RowDTO */
  @Post('tables/:id/rows/:rowId/archive')
  @Contract({ response: RowDTOSchema })
  @HttpCode(200)
  @TenantFrom('table', 'id')
  async archiveOne(@Param('id') tableId: string, @Param('rowId') rowId: string, @Headers('x-wb-client') client: string | undefined): Promise<RowDTO> {
    return this.#setArchivedOne(tableId, rowId, client, true);
  }

  /** POST /v1/tables/:id/rows/:rowId/restore: `t:delete` → RowDTO */
  @Post('tables/:id/rows/:rowId/restore')
  @Contract({ response: RowDTOSchema })
  @HttpCode(200)
  @TenantFrom('table', 'id')
  async restoreOne(@Param('id') tableId: string, @Param('rowId') rowId: string, @Headers('x-wb-client') client: string | undefined): Promise<RowDTO> {
    return this.#setArchivedOne(tableId, rowId, client, false);
  }

  async #setArchivedOne(tableId: string, rowId: string, client: string | undefined, archived: boolean): Promise<RowDTO> {
    const ctx = tenantContext();
    const origin = originOf(client);
    const row = await this.db.withTenant(ctx, async (tx) => {
      const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      const [r] = await this.writer.setArchived(tx, table, [rowId], archived, origin, ctx.actor);
      return r as RowDTO;
    });
    await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, row.id, archived ? 'archived' : 'restored', this.db.lastCommitLsn());
    return row;
  }

  /**
   * POST /v1/tables/:id/rows/archive: `t:delete` → BulkResult. `RowWriter.setArchived` is a single all-or-nothing
   * statement over its whole `rowIds` array (not per-row isolated), so each row gets its own `setArchived([rowId])`
   * call in its own savepoint here — the same per-row isolation as bulk `PATCH`, needed for `BulkResult.failed`.
   */
  @Post('tables/:id/rows/archive')
  @Contract({ body: RowIdsRequestSchema, response: BulkResultSchema })
  @HttpCode(200)
  @TenantFrom('table', 'id')
  async bulkArchive(
    @Param('id') tableId: string,
    @Body(new ZodValidationPipe(RowIdsRequestSchema)) body: RowIdsRequest,
    @Headers('x-wb-client') client: string | undefined,
  ): Promise<BulkResult> {
    const ctx = tenantContext();
    const origin = originOf(client);
    const result: BulkResult = { updated: [], failed: [] };
    await this.db.withTenant(ctx, async (tx) => {
      const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      for (const rowId of body.rowIds) {
        await sql`savepoint bulk_row`.execute(tx);
        try {
          await this.writer.setArchived(tx, table, [rowId], true, origin, ctx.actor);
          await sql`release savepoint bulk_row`.execute(tx);
          result.updated.push(rowId);
        } catch (err) {
          await sql`rollback to savepoint bulk_row`.execute(tx);
          const pe = err instanceof PlatformError ? err : new PlatformError('internal', 'Internal error');
          if ((pe.details as { reason?: string } | undefined)?.reason === 'config_locked') throw pe; // the whole call is refused, not reported row by row
          result.failed.push({ rowId, code: pe.code, message: pe.message });
        }
      }
    });
    for (const rowId of result.updated) await this.realtime.notifyRowChanged(ctx.workspaceId, tableId, rowId, 'archived', this.db.lastCommitLsn());
    return result;
  }
}

/** `x-wb-client: ops|builder` → origin `'ui'` (decision A-10); anything else (incl. absent) → `'api'`. */
function originOf(client: string | undefined): RowOrigin {
  return client === 'ops' || client === 'builder' ? 'ui' : 'api';
}
