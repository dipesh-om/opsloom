import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  type MyReportItem,
  MyReportItemSchema,
  type ReportAccessDTO,
  ReportAccessDTOSchema,
  type ReportAccessPutRequest,
  ReportAccessPutRequestSchema,
  type ReportCreateRequest,
  ReportCreateRequestSchema,
  type ReportDefinitionPutRequest,
  ReportDefinitionPutRequestSchema,
  ReportDefinitionSaveDTOSchema,
  type ReportDefinitionSaveDTO,
  type ReportDTO,
  ReportDTOSchema,
  type ReportListQuery,
  type ReportRefreshDTO,
  ReportRefreshDTOSchema,
  type ReportRowsParams,
  ReportRowsParamsSchema,
  type ReportRowsResult,
  type ReportDiffParams,
  ReportDiffParamsSchema,
  type ReportDiffResult,
  ReportDiffResultSchema,
  ReportRowsResultSchema,
  ReportListQuerySchema,
  type ReportScheduleRequest,
  ReportScheduleRequestSchema,
  type ReportSummaryDTO,
  ReportSummaryDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { QUERY_RATE_LIMITS } from '../rows/query/rate-limits';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from '../workspace/audit-denied.interceptor';
import { RequirePermission } from '../workspace/require-permission';
import { ReportAccessService } from './report-access';
import { ReportDiff } from './report-diff';
import { ReportReader } from './report-reader';
import { ReportsService } from './reports.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

const BuildAcceptedSchema = z.object({ refreshId: z.string() });
const ReportSqlSchema = z.object({ sql: z.string() });

/**
 * Reports CRUD (Track AN Task 19, spec §11.1). Every route needs `manage_reports`, except the list (any member: it holds the reports the caller can read); every route except list and create is
 * 404 while `settings.reports.enabled` is off. A report of another workspace is a 404 (`TenantFrom`).
 */
@Controller('v1')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly reader: ReportReader,
    private readonly differ: ReportDiff,
    private readonly access: ReportAccessService,
  ) {}

  /** GET /v1/workspaces/:ws/reports?q=&status=: a member → ReportSummaryDTO[]: every report for `manage_reports`, else the reports the caller can read */
  @Contract({ query: ReportListQuerySchema, response: z.array(ReportSummaryDTOSchema) })
  @Get('workspaces/:ws/reports')
  @TenantWorkspace()
  list(@Query(new ZodValidationPipe(ReportListQuerySchema)) q: ReportListQuery): Promise<ReportSummaryDTO[]> {
    return this.reports.list(tenantContext(), q);
  }

  /** POST /v1/workspaces/:ws/reports: manage_reports → 201 ReportDTO (draft); 409 duplicate_key, 422 invalid_key / invalid_definition, 429 quota_exceeded */
  @Contract({ body: ReportCreateRequestSchema, response: ReportDTOSchema, status: 201 })
  @Post('workspaces/:ws/reports')
  @ConfigWrite()
  @TenantWorkspace()
  @AuditDenied('report.create')
  @RequirePermission('manage_reports')
  create(@Body(new ZodValidationPipe(ReportCreateRequestSchema)) body: ReportCreateRequest): Promise<ReportDTO> {
    return this.reports.create(tenantContext(), body);
  }

  /** GET /v1/reports/:id: manage_reports → ReportDTO */
  @Contract({ response: ReportDTOSchema })
  @Get('reports/:id')
  @TenantFrom('report', 'id')
  @AuditDenied('report.read')
  @RequirePermission('manage_reports')
  get(@Param('id') id: string): Promise<ReportDTO> {
    return this.reports.get(tenantContext(), id);
  }

  /** PUT /v1/reports/:id/definition: manage_reports → {report, problems}; 409 conflict on a stale lockVersion, 422 invalid_definition */
  @Contract({ body: ReportDefinitionPutRequestSchema, response: ReportDefinitionSaveDTOSchema })
  @Put('reports/:id/definition')
  @ConfigWrite()
  @TenantFrom('report', 'id')
  @AuditDenied('report.update')
  @RequirePermission('manage_reports')
  putDefinition(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ReportDefinitionPutRequestSchema)) body: ReportDefinitionPutRequest,
  ): Promise<ReportDefinitionSaveDTO> {
    return this.reports.put(tenantContext(), id, body);
  }

  /** GET /v1/reports/:id/sql: manage_reports → {sql} (the generated SELECT and the DDL of a build) */
  @Contract({ response: ReportSqlSchema })
  @Get('reports/:id/sql')
  @TenantFrom('report', 'id')
  @AuditDenied('report.read')
  @RequirePermission('manage_reports')
  getSql(@Param('id') id: string): Promise<{ sql: string }> {
    return this.reports.sql(tenantContext(), id);
  }

  // Not @ConfigWrite on purpose: build and refresh materialise a definition; a draft edited in an unlock window must still build later (drift catches the divergence from git).
  /** POST /v1/reports/:id/build: manage_reports → 202 {refreshId}; 422 invalid_definition / report_too_large */
  @Contract({ response: BuildAcceptedSchema, status: 202 })
  @Post('reports/:id/build')
  @HttpCode(202)
  @TenantFrom('report', 'id')
  @AuditDenied('report.build')
  @RequirePermission('manage_reports')
  build(@Param('id') id: string): Promise<{ refreshId: string }> {
    return this.reports.build(tenantContext(), id);
  }

  /** PUT /v1/reports/:id/schedule: manage_reports → ReportDTO; 422 invalid_config (bad cron, under 15 minutes, refreshOnChange not offered) */
  @Contract({ body: ReportScheduleRequestSchema, response: ReportDTOSchema })
  @Put('reports/:id/schedule')
  @ConfigWrite()
  @TenantFrom('report', 'id')
  @AuditDenied('report.schedule')
  @RequirePermission('manage_reports')
  putSchedule(@Param('id') id: string, @Body(new ZodValidationPipe(ReportScheduleRequestSchema)) body: ReportScheduleRequest): Promise<ReportDTO> {
    return this.reports.putSchedule(tenantContext(), id, body);
  }

  /** POST /v1/reports/:id/refresh: manage_reports → 202 ReportRefreshDTO (the active one if any); 409 report_not_ready, 429 rate_limited (1/report/min, 20/workspace/hour) */
  @Contract({ response: ReportRefreshDTOSchema, status: 202 })
  @Post('reports/:id/refresh')
  @HttpCode(202)
  @TenantFrom('report', 'id')
  @AuditDenied('report.refresh')
  @RequirePermission('manage_reports')
  refresh(@Param('id') id: string): Promise<ReportRefreshDTO> {
    return this.reports.refresh(tenantContext(), id);
  }

  /** GET /v1/reports/:id/refreshes: manage_reports → the last 50 refreshes, newest first */
  @Contract({ response: z.array(ReportRefreshDTOSchema) })
  @Get('reports/:id/refreshes')
  @TenantFrom('report', 'id')
  @AuditDenied('report.read')
  @RequirePermission('manage_reports')
  refreshes(@Param('id') id: string): Promise<ReportRefreshDTO[]> {
    return this.reports.refreshes(tenantContext(), id);
  }

  /** DELETE /v1/reports/:id: manage_reports → 204 (drops the objects, then soft-deletes the row); 409 conflict while a refresh runs */
  @Contract({ response: null, status: 204 })
  @Delete('reports/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('report', 'id')
  @AuditDenied('report.delete')
  @RequirePermission('manage_reports')
  remove(@Param('id') id: string): Promise<void> {
    return this.reports.delete(tenantContext(), id);
  }

  /** GET /v1/reports/:id/rows: grant `view` (§8.1, 404 when not granted) → ReportRowsResult; 422 hidden_column / report_scope_unsupported, 409 report_not_ready, 422 invalid_filter / unknown_column / invalid_cursor */
  @Contract({ query: ReportRowsParamsSchema, response: ReportRowsResultSchema })
  @AuditDenied('report.read')
  @Get('reports/:id/rows')
  @TenantFrom('report', 'id')
  rows(@Param('id') id: string, @Query(new ZodValidationPipe(ReportRowsParamsSchema)) q: ReportRowsParams): Promise<ReportRowsResult> {
    return this.reader.rows(tenantContext(), id, q);
  }

  /** GET /v1/reports/:id/diff?against=<id>&keys=…: both reports `view` → ReportDiffResult (exact deltas, b − a); 422 invalid_filter / hidden_column / report_scope_unsupported, 409 report_not_ready */
  @Contract({ query: ReportDiffParamsSchema, response: ReportDiffResultSchema })
  @AuditDenied('report.read')
  @Get('reports/:id/diff')
  @RateLimit('report-diff', QUERY_RATE_LIMITS.export)
  @TenantFrom('report', 'id')
  diff(@Param('id') id: string, @Query(new ZodValidationPipe(ReportDiffParamsSchema)) q: ReportDiffParams): Promise<ReportDiffResult> {
    return this.differ.diff(tenantContext(), id, q);
  }

  /** GET /v1/reports/:id/export: grant `export` + `export_data` → text/csv of the page's columns, filters and order, in batches of 500 */
  @Contract({ query: ReportRowsParamsSchema, response: z.string() })
  @AuditDenied('report.export')
  @Get('reports/:id/export')
  @RateLimit('query-export', QUERY_RATE_LIMITS.export)
  @TenantFrom('report', 'id')
  async exportCsv(@Param('id') id: string, @Query(new ZodValidationPipe(ReportRowsParamsSchema)) q: ReportRowsParams, @Res() res: Response): Promise<void> {
    await this.reader.exportCsv(tenantContext(), id, q, res);
  }

  /** GET /v1/reports/:id/access: manage_reports → ReportAccessDTO (overrides are always empty for now) */
  @Contract({ response: ReportAccessDTOSchema })
  @Get('reports/:id/access')
  @TenantFrom('report', 'id')
  @AuditDenied('report.read')
  @RequirePermission('manage_reports')
  getAccess(@Param('id') id: string): Promise<ReportAccessDTO> {
    return this.access.get(tenantContext(), id);
  }

  /** PUT /v1/reports/:id/access: manage_reports + manage_access → ReportAccessDTO (replaces the grants); 400 bad_request for overrides, 422 unknown_role */
  @Contract({ body: ReportAccessPutRequestSchema, response: ReportAccessDTOSchema })
  @Put('reports/:id/access')
  @ConfigWrite()
  @TenantFrom('report', 'id')
  @AuditDenied('report.access')
  @RequirePermission('manage_reports')
  putAccess(@Param('id') id: string, @Body(new ZodValidationPipe(ReportAccessPutRequestSchema)) body: ReportAccessPutRequest): Promise<ReportAccessDTO> {
    return this.access.put(tenantContext(), id, body);
  }

  /** GET /v1/workspaces/:ws/my-reports: member → the reports the caller can read now */
  @Contract({ response: z.array(MyReportItemSchema) })
  @Get('workspaces/:ws/my-reports')
  @TenantWorkspace()
  myReports(): Promise<MyReportItem[]> {
    return this.access.myReports(tenantContext());
  }
}
