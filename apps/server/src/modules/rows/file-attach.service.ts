import { Inject, Injectable } from '@nestjs/common';
import { FILE_LIMITS, type FileAttachRequest, type FileRef, isUuid } from '@wb/types';
import { sql } from 'kysely';
import { assertWritable } from '../../common/access/column-guard';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { StorageService, tableFilePath } from '../../common/storage/storage.service';
import { DbService } from '../../db/db.service';
import { TableCatalog } from '../tables/table-catalog';
import { tableRef } from '../tables/ddl/physical';
import { writeAuditEntry } from '../workspace/audit.service';
import { attachProblem } from './file-attach';
import { heldFiles } from './held-files';
import { isRowFilePath, isUuidV7 } from './row-file-path';
import { rowSatisfiesPredicate } from './row-queries';
import { RowsService } from './rows.service';

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

/**
 * CE-M5b (docs/architecture/design/ce-m5b-attach-existing-file.md): copies a file another cell holds into the target row's own folder, so no
 * object is ever shared and no delete path needs a reference count. Returns the ref for the caller to write with the ordinary row
 * write. Every refusal of the SOURCE side is the same 404.
 */
@Injectable()
export class FileAttachService {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly rowsService: RowsService,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
    private readonly storage: StorageService,
  ) {}

  async attach(ctx: TenantContext, targetTableId: string, body: FileAttachRequest): Promise<FileRef> {
    const ws = ctx.workspaceId;
    const targetRowId = body.rowId.toLowerCase();

    // 1. the target, exactly as `upload-url` checks it
    const target = await this.db.withTenant(ctx, async (tx) => {
      const meta = await this.catalog.load(tx, targetTableId, { workspaceId: ws });
      if (meta.table.archivedAt !== null) throw new PlatformError('table_archived', 'This table is archived');
      const col = meta.table.columns.find((c) => c.id === body.columnId && (c.type === 'file' || c.type === 'photo_checklist'));
      if (!col) throw new PlatformError('unknown_column', 'columnId must be a live file or photo checklist column of this table', { columnId: body.columnId });
      if (!isUuid(body.rowId)) throw notFound();
      const access = await this.rowAccess.effectiveAccess(ctx, targetTableId);
      const { rel, guard } = tableRef(meta);
      const existing = (await sql<{ id: string }>`select id from ${rel} where ${guard} and id = ${targetRowId}::uuid`.execute(tx)).rows[0];
      if (existing) {
        if (!access.actions.includes('edit')) throw new PlatformError('forbidden', 'You cannot do that here');
        const visible = access.actions.includes('view') && (await rowSatisfiesPredicate(tx, meta, access.rowPredicate.view ?? null, targetRowId));
        if (!visible) throw notFound();
        if (!(await rowSatisfiesPredicate(tx, meta, access.rowPredicate.edit ?? null, targetRowId))) throw new PlatformError('row_scope', 'This row is outside your edit scope');
        assertWritable(access, [col.key]);
      } else {
        if (!isUuidV7(body.rowId)) throw notFound();
        if (!access.actions.includes('create')) throw new PlatformError('forbidden', 'You cannot do that here');
      }
      return { meta, col };
    });

    // 2. the source: the read access `files/download-url` requires, in the caller's own workspace only
    const s = body.source;
    if (!isUuid(s.tableId) || !isUuid(s.rowId) || !isUuid(s.columnId)) throw notFound();
    const sourceMeta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, s.tableId, { workspaceId: ws }));
    if (sourceMeta.table.workspaceId !== ws) throw notFound();
    const sourceCol = sourceMeta.table.columns.find((c) => c.id === s.columnId && (c.type === 'file' || c.type === 'photo_checklist'));
    if (!sourceCol) throw notFound();
    const row = await this.rowsService.get(ctx, sourceMeta, s.rowId); // not_found: missing, or outside the view scope; no `view` is not_found too
    const held = heldFiles(row.values[sourceCol.key]).find((f) => f.path === s.path); // a hidden column is absent from the values
    if (!held || !isRowFilePath(held.path, ws, s.tableId, s.rowId)) throw notFound();

    // 3. what storage holds decides size and type; a missing or unusable object is a missing file
    let info: Awaited<ReturnType<StorageService['objectInfo']>>;
    try {
      info = await this.storage.objectInfo('table-files', held.path);
    } catch (e) {
      if (e instanceof Error && /malformed response|invalid object path/.test(e.message)) throw notFound();
      throw e;
    }
    if (!info) throw notFound();
    const problem = attachProblem(info, held.name, target.col.type as 'file' | 'photo_checklist');
    if (problem === 'file_too_large') throw new PlatformError('file_too_large', 'This file is too large', { maxBytes: FILE_LIMITS.maxBytes });
    if (problem) throw new PlatformError('mime_not_allowed', 'This file cannot be attached here');

    // 4. copy into the target row's folder (the canonical ids of the loaded table, whatever case the URL used), then record the issuance
    // and the audit entry together; if that fails the copy is removed, so a failed call leaves nothing behind
    const targetId = target.meta.table.id;
    const to = tableFilePath(ws, targetId, targetRowId, held.name);
    try {
      await this.storage.copy('table-files', held.path, to);
    } catch (e) {
      // the source object vanished between the check and the copy: the file is gone, not a server fault
      if (e instanceof Error && /failed: 404/.test(e.message)) throw notFound();
      throw e;
    }
    try {
      await this.db.withTenant(ctx, async (tx) => {
        await sql`insert into public.row_file_uploads (workspace_id, table_id, row_id, column_id, path)
          values (${ws}::uuid, ${targetId}::uuid, ${targetRowId}::uuid, ${target.col.id}::uuid, ${to})
          on conflict do nothing`.execute(tx);
        await writeAuditEntry(tx, ctx, {
          action: 'file.attach',
          targetType: 'table',
          targetId,
          data: {
            sourceTableId: s.tableId,
            sourceRowId: s.rowId,
            sourceColumnId: s.columnId,
            targetTableId: targetId,
            targetRowId,
            targetColumnId: target.col.id,
            size: info.size,
          },
        });
      });
    } catch (e) {
      await this.storage.remove('table-files', [to]).catch(() => undefined);
      throw e;
    }
    return { path: to, name: held.name, size: info.size, mime: info.mime };
  }
}
