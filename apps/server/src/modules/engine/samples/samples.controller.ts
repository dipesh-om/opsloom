import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import {
  type WorkflowSample,
  type WorkflowSampleCreate,
  WorkflowSampleCreateSchema,
  WorkflowSampleListSchema,
  WorkflowSampleSchema,
  type WorkflowSampleUpdate,
  WorkflowSampleUpdateSchema,
} from '@wb/types';
import { Contract } from '../../../common/contract';
import { RateLimit } from '../../../common/rate-limit';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { WorkflowSamplesService } from './samples.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/** SP2-02: saved test samples per workflow. Design rights on the workflow for every route (checked in the service). */
@Controller('v1')
export class WorkflowSamplesController {
  constructor(private readonly samples: WorkflowSamplesService) {}

  /** GET /v1/workflows/:id/samples: design → WorkflowSample[] by name */
  @Contract({ response: WorkflowSampleListSchema })
  @Get('workflows/:id/samples')
  @TenantFrom('workflow', 'id')
  list(@Param('id') id: string): Promise<WorkflowSample[]> {
    return this.samples.list(tenantContext(), id);
  }

  /** POST /v1/workflows/:id/samples: design → 201; 409 duplicate_key, 422 validation_failed (unknown transition), 429 quota_exceeded / rate_limited */
  @Contract({ body: WorkflowSampleCreateSchema, response: WorkflowSampleSchema, status: 201 })
  @RateLimit('workflow-samples-write', { capacity: 200, refillPerMinute: 120, perCaller: true })
  @Post('workflows/:id/samples')
  @ConfigWrite()
  @TenantFrom('workflow', 'id')
  create(@Param('id') id: string, @Body(new ZodValidationPipe(WorkflowSampleCreateSchema)) body: WorkflowSampleCreate): Promise<WorkflowSample> {
    return this.samples.create(tenantContext(), id, body);
  }

  /** PUT /v1/workflows/:id/samples/:sid: design → the sample; 404, 409 duplicate_key */
  @Contract({ body: WorkflowSampleUpdateSchema, response: WorkflowSampleSchema })
  @RateLimit('workflow-samples-write', { capacity: 200, refillPerMinute: 120, perCaller: true })
  @Put('workflows/:id/samples/:sid')
  @ConfigWrite()
  @TenantFrom('workflow', 'id')
  update(@Param('id') id: string, @Param('sid') sid: string, @Body(new ZodValidationPipe(WorkflowSampleUpdateSchema)) body: WorkflowSampleUpdate): Promise<WorkflowSample> {
    return this.samples.update(tenantContext(), id, sid, body);
  }

  /** DELETE /v1/workflows/:id/samples/:sid: design → 204; 404 */
  @Contract({ response: null, status: 204 })
  @RateLimit('workflow-samples-write', { capacity: 200, refillPerMinute: 120, perCaller: true })
  @Delete('workflows/:id/samples/:sid')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('workflow', 'id')
  async remove(@Param('id') id: string, @Param('sid') sid: string): Promise<void> {
    await this.samples.remove(tenantContext(), id, sid);
  }
}
