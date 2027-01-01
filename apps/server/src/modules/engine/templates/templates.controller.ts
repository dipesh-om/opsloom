import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type WorkflowTemplate,
  type WorkflowTemplateCreate,
  WorkflowTemplateCreateSchema,
  WorkflowTemplateListSchema,
  WorkflowTemplateSchema,
  type WorkflowTemplateUse,
  WorkflowTemplateUseSchema,
  WorkflowDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import type { ImportResult } from '../workflows.service';
import { WorkflowTemplatesService } from './templates.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

const UseResponseSchema = z.object({
  workflow: WorkflowDTOSchema,
  maskedPaths: z.array(z.string()),
  unresolved: z.array(z.string()),
  foreignIds: z.array(z.string()),
  dropped: z.array(z.string()),
});

/** SP-T4: workspace workflow templates. `design_workflows` for every route (checked in the service). */
@Controller('v1')
export class WorkflowTemplatesController {
  constructor(private readonly templates: WorkflowTemplatesService) {}

  /** GET /v1/workspaces/:ws/workflow-templates: design → WorkflowTemplate[] by name (no document) */
  @Contract({ response: WorkflowTemplateListSchema })
  @Get('workspaces/:ws/workflow-templates')
  @TenantWorkspace()
  list(): Promise<WorkflowTemplate[]> {
    return this.templates.list(tenantContext());
  }

  /** POST /v1/workspaces/:ws/workflow-templates {versionId, name, description?}: design → 201; 404 version, 409 duplicate_key (name taken) */
  @Contract({ body: WorkflowTemplateCreateSchema, response: WorkflowTemplateSchema, status: 201 })
  @Post('workspaces/:ws/workflow-templates')
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(WorkflowTemplateCreateSchema)) body: WorkflowTemplateCreate): Promise<WorkflowTemplate> {
    return this.templates.create(tenantContext(), body);
  }

  /** POST /v1/workspaces/:ws/workflow-templates/:id/use {key?, name?}: design → 201 as an import (new workflow, draft v1); 404, 409 duplicate_key */
  @Contract({ body: WorkflowTemplateUseSchema, response: UseResponseSchema, status: 201 })
  @Post('workspaces/:ws/workflow-templates/:id/use')
  @ConfigWrite()
  @TenantWorkspace()
  use(@Param('id') id: string, @Body(new ZodValidationPipe(WorkflowTemplateUseSchema)) body: WorkflowTemplateUse): Promise<ImportResult> {
    return this.templates.use(tenantContext(), id, body);
  }

  /** DELETE /v1/workspaces/:ws/workflow-templates/:id: design → 204; 404 */
  @Contract({ response: null, status: 204 })
  @Delete('workspaces/:ws/workflow-templates/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantWorkspace()
  async remove(@Param('id') id: string): Promise<void> {
    await this.templates.remove(tenantContext(), id);
  }
}
