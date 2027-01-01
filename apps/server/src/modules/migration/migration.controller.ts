import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type MigrationBatchDTO,
  MigrationBatchDTOSchema,
  type MigrationBulkRowsRequest,
  type MigrationColumnCountRequest,
  MigrationColumnCountRequestSchema,
  type MigrationCountRequest,
  MigrationCountRequestSchema,
  type MigrationCountResult,
  MigrationCountResultSchema,
  type MigrationCurrentDeploymentDTO,
  MigrationCurrentDeploymentDTOSchema,
  type MigrationLegacyIdsRequest,
  MigrationLegacyIdsRequestSchema,
  type MigrationLegacyIdsResult,
  MigrationLegacyIdsResultSchema,
  type MigrationRunCountsRequest,
  MigrationRunCountsRequestSchema,
  type MigrationRunCountsResult,
  MigrationRunCountsResultSchema,
  type MigrationWorkflowsResult,
  MigrationWorkflowsResultSchema,
  MigrationBulkRowsRequestSchema,
  type MigrationBulkRowsResult,
  MigrationBulkRowsResultSchema,
  type MigrationBulkRunsRequest,
  MigrationBulkRunsRequestSchema,
  type MigrationBulkRunsResult,
  MigrationBulkRunsResultSchema,
  type MigrationLedgerRequest,
  type MigrationMembersRequest,
  MigrationMembersRequestSchema,
  type MigrationMembersResult,
  MigrationMembersResultSchema,
  MigrationLedgerRequestSchema,
  type MigrationLedgerResult,
  MigrationLedgerResultSchema,
  type MigrationHistoryRequest,
  MigrationHistoryRequestSchema,
  type MigrationHistoryResult,
  MigrationHistoryResultSchema,
  type MigrationRowsRequest,
  MigrationRowsRequestSchema,
  type MigrationRowsResult,
  MigrationRowsResultSchema,
  type MigrationRunsRequest,
  MigrationRunsRequestSchema,
  type MigrationRunsResult,
  MigrationRunsResultSchema,
  type MigrationWindowDTO,
  MigrationWindowDTOSchema,
  type OpenMigrationBatchRequest,
  OpenMigrationBatchRequestSchema,
  type OpenMigrationWindowRequest,
  OpenMigrationWindowRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { ApiKeyScope } from '../api-keys/api-key.decorators';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { MigrationService } from './migration.service';

/** The owner opens and closes the migration window. User sessions only: no `@ApiKeyScope`, so no key can reach it. */
@Controller('v1/workspaces/:ws/migration/window')
export class MigrationWindowController {
  constructor(private readonly migration: MigrationService) {}

  /** POST: open (or renew) the window for 1-168 hours. Owner only (checked in the database too). */
  @Contract({ body: OpenMigrationWindowRequestSchema, response: MigrationWindowDTOSchema, status: 201 })
  @Post()
  @TenantWorkspace()
  @RateLimit('migration-window', { capacity: 10, refillPerMinute: 10, perCaller: true })
  open(@Body(new ZodValidationPipe(OpenMigrationWindowRequestSchema)) body: OpenMigrationWindowRequest): Promise<MigrationWindowDTO> {
    return this.migration.openWindow(tenantContext(), body.hours);
  }

  /** DELETE: close it now; open batches fail on their next call. */
  @Contract({ response: z.object({ closed: z.number() }) })
  @Delete()
  @TenantWorkspace()
  @RateLimit('migration-window', { capacity: 10, refillPerMinute: 10, perCaller: true })
  close(): Promise<{ closed: number }> {
    return this.migration.closeWindow(tenantContext());
  }
}

/** Read-only: the migration key learns the id of its own workspace's latest deployment (while its migration window is open; no other data). */
@Controller('v1/workspaces/:ws/migration/current-deployment')
export class MigrationCurrentDeploymentController {
  constructor(private readonly migration: MigrationService) {}

  @Contract({ response: MigrationCurrentDeploymentDTOSchema })
  @Get()
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  get(): Promise<MigrationCurrentDeploymentDTO> {
    return this.migration.currentDeployment(tenantContext());
  }
}

/**
 * The read surface: aggregates and ids of the key's own workspace, never a row body. The migration key only (the service re-checks the key, its
 * scope and principal); no window is needed, so the checks made before an import can run before the owner opens one. POST bodies keep value types.
 */
@Controller('v1/workspaces/:ws/migration')
export class MigrationReadController {
  constructor(private readonly migration: MigrationService) {}

  /** The rows of one table, optionally where one column is null, not null or equal to a value (`eq`: not on a protected, calculated or free-text column). */
  @Contract({ body: MigrationCountRequestSchema, response: MigrationCountResultSchema, status: 200 })
  @Post('count')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-read', { capacity: 120, refillPerMinute: 120, perCaller: true })
  count(@Body(new ZodValidationPipe(MigrationCountRequestSchema)) body: MigrationCountRequest): Promise<MigrationCountResult> {
    return this.migration.count(tenantContext(), body);
  }

  /** The rows of one table where one column is not null (`count` with `not_null`). */
  @Contract({ body: MigrationColumnCountRequestSchema, response: MigrationCountResultSchema, status: 200 })
  @Post('count-not-null')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-read', { capacity: 120, refillPerMinute: 120, perCaller: true })
  countNotNull(@Body(new ZodValidationPipe(MigrationColumnCountRequestSchema)) body: MigrationColumnCountRequest): Promise<MigrationCountResult> {
    return this.migration.count(tenantContext(), { table: body.table, where: { column: body.column, op: 'not_null' } }, 'count_not_null');
  }

  /** The distinct non-null values of one column, as a number (not on a protected or calculated column). */
  @Contract({ body: MigrationColumnCountRequestSchema, response: MigrationCountResultSchema, status: 200 })
  @Post('distinct-count')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-read', { capacity: 120, refillPerMinute: 120, perCaller: true })
  distinctCount(@Body(new ZodValidationPipe(MigrationColumnCountRequestSchema)) body: MigrationColumnCountRequest): Promise<MigrationCountResult> {
    return this.migration.distinctCount(tenantContext(), body);
  }

  /** Up to 5000 legacy ids of one source: the row id each became, and the ids never imported. */
  @Contract({ body: MigrationLegacyIdsRequestSchema, response: MigrationLegacyIdsResultSchema, status: 200 })
  @Post('legacy-ids')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-read', { capacity: 120, refillPerMinute: 120, perCaller: true })
  legacyIds(@Body(new ZodValidationPipe(MigrationLegacyIdsRequestSchema)) body: MigrationLegacyIdsRequest): Promise<MigrationLegacyIdsResult> {
    return this.migration.legacyIds(tenantContext(), body);
  }

  /** The workspace's workflows: id, key and the key of the table each is attached to. */
  @Contract({ response: MigrationWorkflowsResultSchema })
  @Get('workflows')
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-read', { capacity: 120, refillPerMinute: 120, perCaller: true })
  workflows(): Promise<MigrationWorkflowsResult> {
    return this.migration.workflows(tenantContext());
  }

  /** The runs of one workflow (by id or key), of every status, by state key; with `state`, the runs in that state only. Counts and state keys, never a run. */
  @Contract({ body: MigrationRunCountsRequestSchema, response: MigrationRunCountsResultSchema, status: 200 })
  @Post('run-counts')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-read', { capacity: 120, refillPerMinute: 120, perCaller: true })
  runCounts(@Body(new ZodValidationPipe(MigrationRunCountsRequestSchema)) body: MigrationRunCountsRequest): Promise<MigrationRunCountsResult> {
    return this.migration.runCounts(tenantContext(), body);
  }
}

/** The import API. The migration API key only (the service re-checks, so a session or internal token is refused). */
@Controller('v1/workspaces/:ws/migration/batches')
export class MigrationBatchController {
  constructor(private readonly migration: MigrationService) {}

  @Contract({ body: OpenMigrationBatchRequestSchema, response: MigrationBatchDTOSchema, status: 201 })
  @Post()
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  open(@Body(new ZodValidationPipe(OpenMigrationBatchRequestSchema)) body: OpenMigrationBatchRequest): Promise<MigrationBatchDTO> {
    return this.migration.openBatch(tenantContext(), body);
  }

  @Contract({ body: MigrationRowsRequestSchema, response: MigrationRowsResultSchema, status: 200 })
  @Post(':id/rows')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  rows(@Param('id') id: string, @Body(new ZodValidationPipe(MigrationRowsRequestSchema)) body: MigrationRowsRequest): Promise<MigrationRowsResult> {
    return this.migration.writeRows(tenantContext(), id, body);
  }

  /** (MIG1-T1) Up to 5000 rows; each is reported `inserted`, `updated`, `unchanged` or `refused` (with a reason code), and a refused row never undoes the others. */
  @Contract({ body: MigrationBulkRowsRequestSchema, response: MigrationBulkRowsResultSchema, status: 200 })
  @Post(':id/rows/bulk')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  rowsBulk(@Param('id') id: string, @Body(new ZodValidationPipe(MigrationBulkRowsRequestSchema)) body: MigrationBulkRowsRequest): Promise<MigrationBulkRowsResult> {
    return this.migration.writeRowsBulk(tenantContext(), id, body);
  }

  /** (MIG1-T2) Up to 5000 run items; each is reported `adopted`, `unchanged` or `refused` (with a reason code), and a refused item never undoes the others. */
  @Contract({ body: MigrationBulkRunsRequestSchema, response: MigrationBulkRunsResultSchema, status: 200 })
  @Post(':id/runs/bulk')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  runsBulk(@Param('id') id: string, @Body(new ZodValidationPipe(MigrationBulkRunsRequestSchema)) body: MigrationBulkRunsRequest): Promise<MigrationBulkRunsResult> {
    return this.migration.adoptRunsBulk(tenantContext(), id, body);
  }

  @Contract({ body: MigrationRunsRequestSchema, response: MigrationRunsResultSchema, status: 200 })
  @Post(':id/runs')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  runs(@Param('id') id: string, @Body(new ZodValidationPipe(MigrationRunsRequestSchema)) body: MigrationRunsRequest): Promise<MigrationRunsResult> {
    return this.migration.adoptRuns(tenantContext(), id, body);
  }

  @Contract({ body: MigrationHistoryRequestSchema, response: MigrationHistoryResultSchema, status: 200 })
  @Post(':id/history')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  history(@Param('id') id: string, @Body(new ZodValidationPipe(MigrationHistoryRequestSchema)) body: MigrationHistoryRequest): Promise<MigrationHistoryResult> {
    return this.migration.importHistory(tenantContext(), id, body);
  }

  @Contract({ body: MigrationLedgerRequestSchema, response: MigrationLedgerResultSchema, status: 200 })
  @Post(':id/ledger')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  ledger(@Param('id') id: string, @Body(new ZodValidationPipe(MigrationLedgerRequestSchema)) body: MigrationLedgerRequest): Promise<MigrationLedgerResult> {
    return this.migration.importLedgerHistory(tenantContext(), id, body);
  }

  @Contract({ body: MigrationMembersRequestSchema, response: MigrationMembersResultSchema, status: 200 })
  @Post(':id/members')
  @HttpCode(200)
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  members(@Param('id') id: string, @Body(new ZodValidationPipe(MigrationMembersRequestSchema)) body: MigrationMembersRequest): Promise<MigrationMembersResult> {
    return this.migration.writeMembers(tenantContext(), id, body);
  }

  @Contract({ response: MigrationBatchDTOSchema, status: 200 })
  @Post(':id/close')
  @HttpCode(200)
  @RateLimit('migration-batch', { capacity: 120, refillPerMinute: 120, perCaller: true })
  @ApiKeyScope('migration:write')
  @TenantWorkspace()
  close(@Param('id') id: string): Promise<MigrationBatchDTO> {
    return this.migration.closeBatch(tenantContext(), id);
  }
}
