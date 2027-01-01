import { Body, Controller, Param, Post } from '@nestjs/common';
import { type WorkflowSample, type WorkflowSampleFromDryRun, WorkflowSampleFromDryRunSchema, WorkflowSampleSchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { ConfigWrite } from '../../config/lock/config-write.decorator';
import { RateLimit } from '../../../common/rate-limit';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { SampleCaptureService } from './sample-capture.service';

/** SP2-02 slice 2: `POST /v1/workflows/:id/samples/from-dry-run`: design → 201 sample (row snapshot taken by the server as the saver). */
@Controller('v1')
export class SampleCaptureController {
  constructor(private readonly capture: SampleCaptureService) {}

  @ConfigWrite()
  @Contract({ body: WorkflowSampleFromDryRunSchema, response: WorkflowSampleSchema, status: 201 })
  @RateLimit('workflow-samples-write', { capacity: 200, refillPerMinute: 120, perCaller: true })
  @Post('workflows/:id/samples/from-dry-run')
  @TenantFrom('workflow', 'id')
  fromDryRun(@Param('id') id: string, @Body(new ZodValidationPipe(WorkflowSampleFromDryRunSchema)) body: WorkflowSampleFromDryRun): Promise<WorkflowSample> {
    return this.capture.fromDryRun(tenantContext(), id, body);
  }
}
