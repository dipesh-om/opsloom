import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  type AuditEntryDTO,
  AuditEntryDTOSchema,
  type AuditExportJobDTO,
  AuditExportJobDTOSchema,
  type AuditExportQuery,
  AuditExportQuerySchema,
  type AuditQuery,
  AuditQuerySchema,
  type Page,
  PageSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from './audit-denied.interceptor';
import { AuditExportJobsService } from './audit-export-jobs.service';
import { AuditExportService } from './audit-export.service';
import { AuditService } from './audit.service';
import { RequirePermission } from './require-permission';

@Controller('v1/workspaces')
export class AuditController {
  constructor(
    private readonly audit: AuditService,
    private readonly exporter: AuditExportService,
    private readonly exportJobs: AuditExportJobsService,
  ) {}

  /** GET /v1/workspaces/:ws/audit: `view_audit` → Page<AuditEntryDTO>, newest first. Reads are not `@AuditDenied`. */
  @Get(':ws/audit')
  @Contract({ query: AuditQuerySchema, response: PageSchema(AuditEntryDTOSchema) })
  @TenantWorkspace()
  @RequirePermission('view_audit')
  list(@Query(new ZodValidationPipe(AuditQuerySchema)) q: AuditQuery): Promise<Page<AuditEntryDTO>> {
    return this.audit.list(tenantContext(), q);
  }

  /**
   * GET /v1/workspaces/:ws/audit/export (SP1-05): `view_audit` + `export_data` → the rows of the required `from`..`to` range as
   * CSV or JSONL (`format`), with the viewer's filters, streamed in batches. 422 `validation_failed` above 1M rows; the export is audited.
   */
  @Get(':ws/audit/export')
  @Contract({ query: AuditExportQuerySchema, response: z.string() })
  @AuditDenied('audit.export')
  @TenantWorkspace()
  @RequirePermission('export_data')
  @RateLimit('audit-export', { capacity: 6, refillPerMinute: 6, perCaller: true })
  async export(@Query(new ZodValidationPipe(AuditExportQuerySchema)) q: AuditExportQuery, @Res() res: Response): Promise<void> {
    await this.exporter.export(tenantContext(), q, res);
  }

  /**
   * POST /v1/workspaces/:ws/audit/export-jobs (SP1-05b): the same range and filters as the synchronous export, run in the background so a
   * range of any size up to 1M rows can be taken. 202 with the job; 409 `conflict` while the caller has another unfinished export.
   */
  @Post(':ws/audit/export-jobs')
  @Contract({ body: AuditExportQuerySchema, response: AuditExportJobDTOSchema })
  @HttpCode(202)
  @AuditDenied('audit.export')
  @TenantWorkspace()
  @RequirePermission('export_data')
  @RateLimit('audit-export-job', { capacity: 6, refillPerMinute: 6, perCaller: true })
  requestExport(@Body(new ZodValidationPipe(AuditExportQuerySchema)) q: AuditExportQuery): Promise<AuditExportJobDTO> {
    return this.exportJobs.request(tenantContext(), q);
  }

  /** GET /v1/workspaces/:ws/audit/export-jobs: the caller's own recent exports, newest first. Nobody else's are visible. */
  @Get(':ws/audit/export-jobs')
  @Contract({ response: z.array(AuditExportJobDTOSchema) })
  @TenantWorkspace()
  @RequirePermission('export_data')
  listExports(): Promise<AuditExportJobDTO[]> {
    return this.exportJobs.list(tenantContext());
  }

  @Get(':ws/audit/export-jobs/:id')
  @Contract({ response: AuditExportJobDTOSchema })
  @TenantWorkspace()
  @RequirePermission('export_data')
  exportStatus(@Param('id', new ZodValidationPipe(z.guid())) id: string): Promise<AuditExportJobDTO> {
    return this.exportJobs.get(tenantContext(), id);
  }

  /** GET .../export-jobs/:id/download: the finished file (CSV or JSONL), until it expires. 404 for anyone but the requester. */
  @Get(':ws/audit/export-jobs/:id/download')
  @Contract({ response: z.string() })
  @AuditDenied('audit.export')
  @TenantWorkspace()
  @RequirePermission('export_data')
  @RateLimit('audit-export-download', { capacity: 6, refillPerMinute: 6, perCaller: true })
  async downloadExport(@Param('id', new ZodValidationPipe(z.guid())) id: string, @Res() res: Response): Promise<void> {
    await this.exportJobs.download(tenantContext(), id, res);
  }

  /** DELETE .../export-jobs/:id: cancels an unfinished export, or discards a finished one early (the file is deleted). */
  @Delete(':ws/audit/export-jobs/:id')
  @Contract({ response: AuditExportJobDTOSchema })
  @TenantWorkspace()
  @RequirePermission('export_data')
  discardExport(@Param('id', new ZodValidationPipe(z.guid())) id: string): Promise<AuditExportJobDTO> {
    return this.exportJobs.discard(tenantContext(), id);
  }
}
