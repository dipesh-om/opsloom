import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type CancelRunRequest,
  CancelRunRequestSchema,
  type Page,
  PageSchema,
  type RunDetailDTO,
  RunDetailDTOSchema,
  type RunDTO,
  RunDTOSchema,
  type RunsQuery,
  RunsQuerySchema,
  type RunSummaryDTO,
  RunSummaryDTOSchema,
  type SlaQuery,
  SlaQuerySchema,
  type SlaDueRunDTO,
  SlaDueRunDTOSchema,
  type StartBoundRunRequest,
  StartBoundRunRequestSchema,
  type StartRunRequest,
  StartRunRequestSchema,
} from '@wb/types';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { Idempotent } from '../../idempotency/idempotent.decorator';
import { TenantFrom, TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { RunSlaService } from './run-sla.service';
import { RunsService } from './runs.service';
import { StartRunService } from './start-run.service';

/**
 * Runs (02 §3, Track D Task 7): start (standalone, or bound to a row), cancel and the reads. Rights are checked in the
 * services: `can_start` (+ `t:edit` on the row / `t:create` for `createRow`) for a start, the starter or `monitor_runs`
 * for a cancel, and `RunAccess` (unreadable is `404`) for every run read.
 */
@Controller('v1')
export class RunsController {
  constructor(
    private readonly starts: StartRunService,
    private readonly runs: RunsService,
    private readonly sla: RunSlaService,
  ) {}

  /** POST /v1/workflows/:id/runs: can_start (+ t:create for createRow) → 201 RunDTO; cannot_start, invalid_form, type_mismatch, run_exists */
  @Contract({ body: StartRunRequestSchema, response: RunDTOSchema, status: 201 })
  @Post('workflows/:id/runs')
  @Idempotent('runs.start')
  @TenantFrom('workflow', 'id')
  start(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(StartRunRequestSchema)) body: StartRunRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<RunDTO> {
    const ctx = tenantContext();
    return this.starts.start(ctx, { workflowId: id, input: body.input, rowRef: body.rowRef, createRow: body.createRow, startedBy: ctx.actor.userId, idempotencyKey });
  }

  /** POST /v1/tables/:id/rows/:rowId/runs/:statusColumnId: can_start + t:edit → 201 RunDTO; run_exists */
  @Contract({ body: StartBoundRunRequestSchema, response: RunDTOSchema, status: 201 })
  @Post('tables/:id/rows/:rowId/runs/:statusColumnId')
  @Idempotent('runs.start_bound')
  @TenantFrom('table', 'id')
  async startBound(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Param('statusColumnId') statusColumnId: string,
    @Body(new ZodValidationPipe(StartBoundRunRequestSchema)) body: StartBoundRunRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<RunDTO> {
    const ctx = tenantContext();
    const workflowId = await this.starts.workflowOfStatusColumn(ctx, tableId, statusColumnId);
    return this.starts.start(ctx, { workflowId, input: body.input, rowRef: { tableId, rowId }, statusColumnId, startedBy: ctx.actor.userId, idempotencyKey });
  }

  /** GET /v1/workspaces/:ws/runs: member (only runs the caller may read) → Page<RunSummaryDTO>, newest start first */
  @Contract({ query: RunsQuerySchema, response: PageSchema(RunSummaryDTOSchema) })
  @Get('workspaces/:ws/runs')
  @TenantWorkspace()
  list(@Query(new ZodValidationPipe(RunsQuerySchema)) q: RunsQuery): Promise<Page<RunSummaryDTO>> {
    return this.runs.list(tenantContext(), q);
  }

  /**
   * GET /v1/workspaces/:ws/runs/sla: member (only runs the caller may read, the run list's rule) → Page<SlaDueRunDTO>, soonest due first.
   * Running runs with a pending timer, one row each; `status` is `breached` (due, not fired), `at_risk` (under 20% of the wait left) or `ok`.
   */
  @Contract({ query: SlaQuerySchema, response: PageSchema(SlaDueRunDTOSchema) })
  @Get('workspaces/:ws/runs/sla')
  @TenantWorkspace()
  slaList(@Query(new ZodValidationPipe(SlaQuerySchema)) q: SlaQuery): Promise<Page<SlaDueRunDTO>> {
    return this.sla.list(tenantContext(), q);
  }

  /** GET /v1/runs/:runId: run readable (404 otherwise) → RunDetailDTO */
  @Contract({ response: RunDetailDTOSchema })
  @Get('runs/:runId')
  @TenantFrom('run', 'runId')
  get(@Param('runId') runId: string): Promise<RunDetailDTO> {
    return this.runs.get(tenantContext(), runId);
  }

  /** POST /v1/runs/:runId/cancel: starter or monitor_runs → 200 RunDTO; 409 run_not_running */
  @Contract({ body: CancelRunRequestSchema, response: RunDTOSchema })
  @Post('runs/:runId/cancel')
  @HttpCode(200)
  @TenantFrom('run', 'runId')
  cancel(@Param('runId') runId: string, @Body(new ZodValidationPipe(CancelRunRequestSchema)) body: CancelRunRequest): Promise<RunDTO> {
    return this.runs.cancel(tenantContext(), runId, body);
  }
}
