import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type EventDTO,
  EventDTOSchema,
  type JobDTO,
  JobDTOSchema,
  type LedgerQuery,
  LedgerQuerySchema,
  type Page,
  PageSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { RequirePermission } from '../workspace/require-permission';
import { LedgerService } from './ledger.service';

/** Event and job ledgers (02 §3, Track D Task 6). All three routes need `monitor_runs` (403 `missing_permission`). */
@Controller('v1')
export class LedgerController {
  constructor(private readonly ledger: LedgerService) {}

  /** GET /v1/workspaces/:ws/events: monitor_runs → Page<EventDTO>, newest first; filters `kind` (type), `run` */
  @Contract({ query: LedgerQuerySchema, response: PageSchema(EventDTOSchema) })
  @Get('workspaces/:ws/events')
  @TenantWorkspace()
  @RequirePermission('monitor_runs')
  events(@Query(new ZodValidationPipe(LedgerQuerySchema)) q: LedgerQuery): Promise<Page<EventDTO>> {
    return this.ledger.events(tenantContext(), q);
  }

  /** GET /v1/workspaces/:ws/jobs: monitor_runs → Page<JobDTO>, newest first; filters `status`, `kind`, `run` */
  @Contract({ query: LedgerQuerySchema, response: PageSchema(JobDTOSchema) })
  @Get('workspaces/:ws/jobs')
  @TenantWorkspace()
  @RequirePermission('monitor_runs')
  jobs(@Query(new ZodValidationPipe(LedgerQuerySchema)) q: LedgerQuery): Promise<Page<JobDTO>> {
    return this.ledger.jobsPage(tenantContext(), q);
  }

  /** POST /v1/jobs/:id/retry: monitor_runs → 200 JobDTO (pending); 409 job_not_retryable unless failed|dead */
  @Contract({ response: JobDTOSchema })
  @Post('jobs/:id/retry')
  @HttpCode(200)
  @TenantFrom('job', 'id')
  @RequirePermission('monitor_runs')
  retry(@Param('id') id: string): Promise<JobDTO> {
    return this.ledger.retry(tenantContext(), id);
  }
}
