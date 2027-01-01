import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  type AuditExportJobDTO,
  AuditExportJobDTOSchema,
  type DeleteWorkspaceRequest,
  DeleteWorkspaceRequestSchema,
  type RestoreWorkspaceRequest,
  RestoreWorkspaceRequestSchema,
  PageSchema,
  type Page,
  type PlatformAuditEntryDTO,
  PlatformAuditEntryDTOSchema,
  type PlatformAuditExportQuery,
  PlatformAuditExportQuerySchema,
  type PlatformAuditQuery,
  PlatformAuditQuerySchema,
  type PlatformWorkspaceDetailDTO,
  PlatformWorkspaceDetailDTOSchema,
  type WorkspaceUsageDTO,
  WorkspaceUsageDTOSchema,
  type PlatformWorkspaceSummaryDTO,
  PlatformWorkspaceSummaryDTOSchema,
  type PlatformWorkspacesQuery,
  PlatformWorkspacesQuerySchema,
  type ResumeWorkspaceRequest,
  ResumeWorkspaceRequestSchema,
  type SuspendWorkspaceRequest,
  SuspendWorkspaceRequestSchema,
  type UpdateWorkspaceQuotasRequest,
  UpdateWorkspaceQuotasRequestSchema,
  type WorkspaceQuotasDTO,
  WorkspaceQuotasDTOSchema,
  WorkspaceStatusEnum,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { PlatformAuditExportJobsService } from './audit-export-jobs.service';
import { PlatformAuditExportService } from './audit-export.service';
import { type LifecycleResult, LifecycleService } from './lifecycle.service';
import { platformContext } from './platform-context';
import { PlatformAuditDenied, PlatformRoute } from './platform-route.decorator';
import { PlatformWorkspacesService } from './workspaces.service';

const IdParam = new ZodValidationPipe(z.guid());
const LifecycleResultSchema = z.object({
  id: z.string(),
  status: WorkspaceStatusEnum,
  statusReason: z.string().nullable(),
  details: z.object({ heldJobsOverMaxAge: z.number() }).optional(),
  purgeAfter: z.string().nullable().optional(),
});

/**
 * Platform workspaces (02 §12.4): list and detail (metadata only; the key is on the detail), suspend, resume and quotas.
 */
@Controller('v1/platform/workspaces')
export class PlatformWorkspacesController {
  constructor(
    private readonly lifecycle: LifecycleService,
    private readonly workspaces: PlatformWorkspacesService,
  ) {}

  /** GET /v1/platform/workspaces: `view_platform` → Page<PlatformWorkspaceSummaryDTO>; `q` is a name or slug prefix or an exact owner email. */
  @Get()
  @Contract({ query: PlatformWorkspacesQuerySchema, response: PageSchema(PlatformWorkspaceSummaryDTOSchema) })
  @PlatformRoute('view_platform', { action: 'workspaces.list' })
  list(@Query(new ZodValidationPipe(PlatformWorkspacesQuerySchema)) q: PlatformWorkspacesQuery): Promise<Page<PlatformWorkspaceSummaryDTO>> {
    return this.workspaces.list(platformContext(), q);
  }

  /** GET /v1/platform/workspaces/:id: `view_platform` → counts, active grants, db role, recent actions and the workspace key; no tenant content. */
  @Get(':id')
  @Contract({ response: PlatformWorkspaceDetailDTOSchema })
  @PlatformRoute('view_platform', { action: 'workspaces.get' })
  detail(@Param('id', IdParam) id: string): Promise<PlatformWorkspaceDetailDTO> {
    return this.workspaces.detail(platformContext(), id);
  }

  /** GET /v1/platform/workspaces/:id/usage: `view_platform` → 30 days of rows per day and 720 hours of runs, with the quotas. */
  @Get(':id/usage')
  @Contract({ response: WorkspaceUsageDTOSchema })
  @PlatformRoute('view_platform', { action: 'workspaces.usage' })
  usage(@Param('id', IdParam) id: string): Promise<WorkspaceUsageDTO> {
    return this.workspaces.usage(platformContext(), id);
  }

  /** POST /v1/platform/workspaces/:id/suspend: `manage_platform_workspaces` → status; `invalid_workspace_transition`, `not_found`. */
  @Post(':id/suspend')
  @HttpCode(200)
  @Contract({ body: SuspendWorkspaceRequestSchema, response: LifecycleResultSchema })
  @PlatformRoute('manage_platform_workspaces', { action: 'workspaces.suspend' })
  @PlatformAuditDenied('workspaces.suspend')
  suspend(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(SuspendWorkspaceRequestSchema)) body: SuspendWorkspaceRequest): Promise<LifecycleResult> {
    return this.lifecycle.suspend(platformContext(), id, body);
  }

  /** POST /v1/platform/workspaces/:id/resume: `manage_platform_workspaces` → status and `details.heldJobsOverMaxAge`. */
  @Post(':id/resume')
  @HttpCode(200)
  @Contract({ body: ResumeWorkspaceRequestSchema, response: LifecycleResultSchema })
  @PlatformRoute('manage_platform_workspaces', { action: 'workspaces.resume' })
  @PlatformAuditDenied('workspaces.resume')
  resume(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(ResumeWorkspaceRequestSchema)) body: ResumeWorkspaceRequest): Promise<LifecycleResult> {
    return this.lifecycle.resume(platformContext(), id, body);
  }

  /** POST /v1/platform/workspaces/:id/delete: `delete_workspaces` → status `deleting` and `purgeAfter`; `confirmation_mismatch`, `workspace_not_suspended`. */
  @Post(':id/delete')
  @HttpCode(200)
  @Contract({ body: DeleteWorkspaceRequestSchema, response: LifecycleResultSchema })
  @PlatformRoute('delete_workspaces', { action: 'workspaces.delete' })
  @PlatformAuditDenied('workspaces.delete')
  delete(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(DeleteWorkspaceRequestSchema)) body: DeleteWorkspaceRequest): Promise<LifecycleResult> {
    return this.lifecycle.delete(platformContext(), id, body);
  }

  /** POST /v1/platform/workspaces/:id/restore: `delete_workspaces` (platform_owner) → status `suspended`; `purge_started` once the grace period is over. */
  @Post(':id/restore')
  @HttpCode(200)
  @Contract({ body: RestoreWorkspaceRequestSchema, response: LifecycleResultSchema })
  @PlatformRoute('delete_workspaces', { action: 'workspaces.restore' })
  @PlatformAuditDenied('workspaces.restore')
  restore(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(RestoreWorkspaceRequestSchema)) body: RestoreWorkspaceRequest): Promise<LifecycleResult> {
    return this.lifecycle.restore(platformContext(), id, body);
  }

  /** PUT /v1/platform/workspaces/:id/quotas: `manage_platform_workspaces` → WorkspaceQuotasDTO (the fields given change). */
  @Put(':id/quotas')
  @Contract({ body: UpdateWorkspaceQuotasRequestSchema, response: WorkspaceQuotasDTOSchema })
  @PlatformRoute('manage_platform_workspaces', { action: 'workspaces.quotas' })
  @PlatformAuditDenied('workspaces.quotas')
  quotas(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(UpdateWorkspaceQuotasRequestSchema)) body: UpdateWorkspaceQuotasRequest): Promise<WorkspaceQuotasDTO> {
    return this.lifecycle.setQuotas(platformContext(), id, body);
  }
}

/** The platform audit trail (02 §12.4): append-only, filtered by action (a prefix when it ends with a dot), actor and workspace. */
@Controller('v1/platform/audit')
export class PlatformAuditController {
  constructor(
    private readonly workspaces: PlatformWorkspacesService,
    private readonly exporter: PlatformAuditExportService,
    private readonly exportJobs: PlatformAuditExportJobsService,
  ) {}

  /** GET /v1/platform/audit: `view_platform` → Page<PlatformAuditEntryDTO>, newest first. */
  @Get()
  @Contract({ query: PlatformAuditQuerySchema, response: PageSchema(PlatformAuditEntryDTOSchema) })
  @PlatformRoute('view_platform', { action: 'audit.list' })
  list(@Query(new ZodValidationPipe(PlatformAuditQuerySchema)) q: PlatformAuditQuery): Promise<Page<PlatformAuditEntryDTO>> {
    return this.workspaces.audit(platformContext(), q);
  }

  /** GET /v1/platform/audit/export (SP1-05): `view_platform` → the rows of the required `from`..`to` range as CSV or JSONL, with the viewer's filters, streamed. Audited as `platform.audit.exported`; 429 above two exports at once. */
  @Get('export')
  @Contract({ query: PlatformAuditExportQuerySchema, response: z.string() })
  @PlatformRoute('view_platform', { action: 'audit.export' })
  async export(@Query(new ZodValidationPipe(PlatformAuditExportQuerySchema)) q: PlatformAuditExportQuery, @Res() res: Response): Promise<void> {
    await this.exporter.export(platformContext(), q, res);
  }

  /**
   * POST /v1/platform/audit/export-jobs (SP1-05b): the same range and filters as the synchronous export, run in the background so a
   * range above the synchronous cap, up to 1M rows, can be taken. 202 with the job; 409 `conflict` while the caller has another unfinished export.
   */
  @Post('export-jobs')
  @Contract({ body: PlatformAuditExportQuerySchema, response: AuditExportJobDTOSchema })
  @HttpCode(202)
  @PlatformRoute('view_platform', { action: 'audit.export_jobs.request' })
  requestExport(@Body(new ZodValidationPipe(PlatformAuditExportQuerySchema)) q: PlatformAuditExportQuery): Promise<AuditExportJobDTO> {
    return this.exportJobs.request(platformContext(), q);
  }

  /** GET /v1/platform/audit/export-jobs: the caller's own recent exports, newest first. Nobody else's are visible. */
  @Get('export-jobs')
  @Contract({ response: z.array(AuditExportJobDTOSchema) })
  @PlatformRoute('view_platform', { action: 'audit.export_jobs.list' })
  listExports(): Promise<AuditExportJobDTO[]> {
    return this.exportJobs.list(platformContext());
  }

  @Get('export-jobs/:id')
  @Contract({ response: AuditExportJobDTOSchema })
  @PlatformRoute('view_platform', { action: 'audit.export_jobs.get' })
  exportStatus(@Param('id', IdParam) id: string): Promise<AuditExportJobDTO> {
    return this.exportJobs.get(platformContext(), id);
  }

  /** GET .../export-jobs/:id/download: the finished file (CSV or JSONL), until it expires. 404 for anyone but the requester. */
  @Get('export-jobs/:id/download')
  @Contract({ response: z.string() })
  @PlatformRoute('view_platform', { action: 'audit.export_jobs.download' })
  async downloadExport(@Param('id', IdParam) id: string, @Res() res: Response): Promise<void> {
    await this.exportJobs.download(platformContext(), id, res);
  }

  /** DELETE .../export-jobs/:id: cancels an unfinished export, or discards a finished one early (the file is deleted). */
  @Delete('export-jobs/:id')
  @Contract({ response: AuditExportJobDTOSchema })
  @PlatformRoute('view_platform', { action: 'audit.export_jobs.discard' })
  discardExport(@Param('id', IdParam) id: string): Promise<AuditExportJobDTO> {
    return this.exportJobs.discard(platformContext(), id);
  }
}
