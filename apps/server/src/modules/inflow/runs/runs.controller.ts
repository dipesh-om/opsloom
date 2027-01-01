import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { type InflowRun, InflowRunDetailDTOSchema, type InflowRunDetailDTO, InflowRunSchema, type LedgerQuery, LedgerQuerySchema, type Page, PageSchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { AuditDenied } from '../../workspace/audit-denied.interceptor';
import { RequirePermission } from '../../workspace/require-permission';
import { InflowRunsService } from '../runtime/runs.service';
import { InflowRunHistory } from './run-history.service';

/** 02 §3 InflowModule: run history, detail and cancel (Task 11). Reads need `view_inflow_runs` (or `manage_inflow`), cancel `manage_inflow`. */
@Controller('v1/inflow')
export class RunsController {
  constructor(
    private readonly history: InflowRunHistory,
    private readonly runs: InflowRunsService,
  ) {}

  /** GET /v1/inflow/syncs/:id/runs: `view_inflow_runs` → Page<InflowRun>, newest first */
  @Get('syncs/:id/runs')
  @Contract({ query: LedgerQuerySchema, response: PageSchema(InflowRunSchema) })
  @TenantFrom('inflow_sync', 'id')
  list(@Param('id') id: string, @Query(new ZodValidationPipe(LedgerQuerySchema)) q: LedgerQuery): Promise<Page<InflowRun>> {
    return this.history.list(tenantContext(), id, q);
  }

  /** GET /v1/inflow/runs/:id: `view_inflow_runs` → {run, errors (≤ 1,000)} */
  @Get('runs/:id')
  @Contract({ response: InflowRunDetailDTOSchema })
  @TenantFrom('inflow_run', 'id')
  detail(@Param('id') id: string): Promise<InflowRunDetailDTO> {
    return this.history.detail(tenantContext(), id);
  }

  /** POST /v1/inflow/runs/:id/cancel: `manage_inflow` → InflowRun; `409 run_not_running` */
  @Post('runs/:id/cancel')
  @Contract({ response: InflowRunSchema, status: 201 })
  @TenantFrom('inflow_run', 'id')
  @AuditDenied('inflow_run.cancel')
  @RequirePermission('manage_inflow')
  cancel(@Param('id') id: string): Promise<InflowRun> {
    return this.runs.cancel(tenantContext(), id);
  }

  /**
   * POST /v1/inflow/runs/:id/approve: `manage_inflow` → the real InflowRun it starts (CE-M6). The run must be a finished
   * CSV dry run; `403 four_eyes` when the caller started it; `409 conflict` when it is not approvable or already approved.
   */
  @Post('runs/:id/approve')
  @Contract({ response: InflowRunSchema, status: 201 })
  @TenantFrom('inflow_run', 'id')
  @AuditDenied('inflow_run.approve')
  @RequirePermission('manage_inflow')
  approve(@Param('id') id: string): Promise<InflowRun> {
    return this.runs.approveDryRun(tenantContext(), id);
  }
}
