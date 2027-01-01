import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import {
  type CsvImportRequest,
  CsvImportRequestSchema,
  type CsvUploadUrlRequest,
  CsvUploadUrlRequestSchema,
  type InflowRun,
  InflowRunSchema,
  type SignedUploadDTO,
  SignedUploadDTOSchema,
} from '@wb/types';
import { Contract } from '../../../common/contract';
import { PlatformError } from '../../../common/errors';
import { RateLimit } from '../../../common/rate-limit';
import { UPLOAD_LINK_CAP } from '../../../common/storage/storage-common';
import { importFilePath, StorageService } from '../../../common/storage/storage.service';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { DbService } from '../../../db/db.service';
import { TenantFrom, TenantFromBody } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { AuditDenied } from '../../workspace/audit-denied.interceptor';
import { RequireAnyPermission } from '../../workspace/require-permission';
import { InflowRunsService } from '../runtime/runs.service';
import { IMPORT_BUCKET } from './csv-source';
import { InflowImportAccess } from './import-access';

/** The `inflow-imports` bucket limit (`0007`, 512 MiB). The self-hosted storage-api caps a single upload lower (50 MiB, `FILE_SIZE_LIMIT`). */
export const CSV_MAX_BYTES = 512 * 1024 * 1024;
/** The signed POST policy pins this Content-Type; the client sends it whatever the browser guessed for the file. */
const CSV_UPLOAD_MIME = 'text/csv';
const NAME_MAX = 255;

/**
 * `path` must be exactly `<ws>/<syncId>/<file>`: this workspace, this sync, one file segment. Anything else (another
 * workspace or sync, a nested or traversing path, control characters or backslashes) is `422 bad_path` and never reaches
 * Storage. The object name itself was made by `importFilePath` (`<uuidv7>-<safe name>`).
 */
export function assertImportPath(ws: string, syncId: string, path: string): void {
  const prefix = `${ws.toLowerCase()}/${syncId.toLowerCase()}/`;
  // eslint-disable-next-line no-control-regex
  const unsafe = /[\u0000-\u001f\u007f\\]/;
  if (path.length > 1024 || !path.startsWith(prefix)) throw new PlatformError('bad_path', 'The file is not one of this sync\'s uploads.');
  const name = path.slice(prefix.length);
  if (name === '' || name.includes('/') || name.includes('..') || unsafe.test(name)) {
    throw new PlatformError('bad_path', 'The file is not one of this sync\'s uploads.');
  }
}

/**
 * 02 §3 InflowModule, Task 12: CSV import. Uploads never touch Storage directly from a client: the service signs an upload
 * URL for `<ws>/<syncId>/<uuid>-<safeName>` (signed POST policy, size-capped), the client
 * POSTs the file to the signed GCS policy, and `POST /syncs/:id/csv` starts a run over that object. Reads happen only in the chunk
 * worker, server-side.
 */
@Controller('v1/inflow')
export class CsvController {
  constructor(
    private readonly db: DbService,
    private readonly storage: StorageService,
    private readonly runs: InflowRunsService,
    private readonly importAccess: InflowImportAccess,
  ) {}

  /** POST /v1/inflow/csv/upload-url: `manage_inflow` or `run_inflow_import` (with the table rights, see `InflowImportAccess`) → SignedUploadDTO; `413 file_too_large` over 512 MiB; `429 rate_limited` past the per-person upload-link cap (`UPLOAD_LINK_CAP`) */
  @Post('csv/upload-url')
  @RateLimit('upload-link', UPLOAD_LINK_CAP) // a per-person cap shared with the other two issuers (#969)
  @Contract({ body: CsvUploadUrlRequestSchema, response: SignedUploadDTOSchema, status: 201 })
  @HttpCode(201)
  @TenantFromBody('inflow_sync', 'syncId')
  @AuditDenied('inflow_csv.upload_url')
  @RequireAnyPermission('manage_inflow', 'run_inflow_import')
  async uploadUrl(@Body(new ZodValidationPipe(CsvUploadUrlRequestSchema)) body: CsvUploadUrlRequest): Promise<SignedUploadDTO> {
    const ctx = tenantContext();
    await this.importAccess.assertMayImport(ctx, body.syncId.toLowerCase());
    if (body.size > CSV_MAX_BYTES) throw new PlatformError('file_too_large', 'This file is too large.', { maxBytes: CSV_MAX_BYTES });
    if (body.name.length > NAME_MAX) {
      throw new PlatformError('validation_failed', 'name is too long', { issues: [{ path: ['name'], message: `name must be at most ${NAME_MAX} characters` }] });
    }
    const syncId = body.syncId.toLowerCase(); // the import route compares the path prefix with the canonical id
    await this.#assertCsvSync(ctx.workspaceId, syncId);
    return this.storage.signedUploadUrl(IMPORT_BUCKET, importFilePath(ctx.workspaceId, syncId, body.name), {
      maxBytes: CSV_MAX_BYTES,
      mime: CSV_UPLOAD_MIME,
    });
  }

  /** POST /v1/inflow/syncs/:id/csv: `manage_inflow` or `run_inflow_import` → InflowRun; `422 bad_path`, `422 not_uploaded`, `409 sync_running`, `429 quota_exceeded` */
  @Post('syncs/:id/csv')
  @Contract({ body: CsvImportRequestSchema, response: InflowRunSchema, status: 201 })
  @TenantFrom('inflow_sync', 'id')
  @AuditDenied('inflow_sync.csv_import')
  @RequireAnyPermission('manage_inflow', 'run_inflow_import')
  async import(@Param('id') id: string, @Body(new ZodValidationPipe(CsvImportRequestSchema)) body: CsvImportRequest): Promise<InflowRun> {
    const ctx = tenantContext();
    id = id.toLowerCase(); // the upload path and the queued messages carry the canonical id
    await this.importAccess.assertMayImport(ctx, id);
    assertImportPath(ctx.workspaceId, id, body.path);
    await this.#assertCsvSync(ctx.workspaceId, id);
    // Storage is asked outside any transaction (Rev 7 H1)
    let info: { size: number; generation: string | null } | null;
    try {
      info = await this.storage.objectInfo(IMPORT_BUCKET, body.path);
    } catch {
      throw new PlatformError('internal', 'Storage could not be reached.');
    }
    if (info === null) throw new PlatformError('not_uploaded', 'No file was uploaded to that path.');
    if (info.size > CSV_MAX_BYTES) throw new PlatformError('file_too_large', 'This file is too large.', { maxBytes: CSV_MAX_BYTES });
    return this.runs.startRun(ctx, id, 'csv', {
      path: body.path,
      hasHeader: body.hasHeader ?? true,
      delimiter: body.delimiter ?? null,
      headers: null,
      offset: 0,
      line: 0,
      generation: info.generation,
      size: info.size,
    }, { dryRun: body.dryRun === true, auditImport: true });
  }

  /** The sync must exist in this workspace and use a `csv` connection (`422 invalid_config` otherwise). */
  async #assertCsvSync(ws: string, syncId: string): Promise<void> {
    const found = await this.db.withTenant(tenantContext(), async (tx) => {
      const r = await tx
        .selectFrom('inflow_syncs as s')
        .leftJoin('inflow_connections as c', (j) => j.onRef('c.workspace_id', '=', 's.workspace_id').onRef('c.id', '=', 's.connection_id'))
        .select('c.connector_key')
        .where('s.workspace_id', '=', ws)
        .where('s.id', '=', syncId)
        .executeTakeFirst();
      return r ? { key: r.connector_key ?? null } : null;
    });
    if (found === null) throw new PlatformError('not_found', 'Not found');
    const key = found.key;
    if (key !== 'csv') throw new PlatformError('invalid_config', 'This sync does not use a CSV import connection.', { connectorKey: key });
  }
}
