import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { type WorkflowSampleRunRequest, WorkflowSampleRunListSchema, WorkflowSampleRunRequestSchema, type WorkflowSampleRunResult } from '@wb/types';
import { Contract } from '../../../common/contract';
import { RateLimit } from '../../../common/rate-limit';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { SampleRunService } from './sample-run.service';

/** SP2-02 slice 3: `POST /v1/workflows/:id/samples/run`: design → 200 results (statuses and keys only); 429 rate_limited. */
@Controller('v1')
export class SampleRunController {
  constructor(private readonly runner: SampleRunService) {}

  @Contract({ body: WorkflowSampleRunRequestSchema, response: WorkflowSampleRunListSchema })
  @RateLimit('workflow-samples-run', { capacity: 60, refillPerMinute: 30, perCaller: true })
  @Post('workflows/:id/samples/run')
  @HttpCode(200)
  @TenantFrom('workflow', 'id')
  run(@Param('id') id: string, @Body(new ZodValidationPipe(WorkflowSampleRunRequestSchema)) body: WorkflowSampleRunRequest): Promise<WorkflowSampleRunResult[]> {
    return this.runner.run(tenantContext(), id, body);
  }
}
