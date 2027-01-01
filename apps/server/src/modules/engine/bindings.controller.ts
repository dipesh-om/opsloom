import { Body, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import {
  type CreateBindingRequest,
  CreateBindingRequestSchema,
  type TableWorkflowDTO,
  TableWorkflowDTOSchema,
  type UpdateBindingRequest,
  type UnpublishPreview,
  UnpublishPreviewSchema,
  type UnpublishWorkflowVersionRequest,
  UnpublishWorkflowVersionRequestSchema,
  type UnpublishWorkflowVersionResult,
  UnpublishWorkflowVersionResultSchema,
  UpdateBindingRequestSchema,
  type UpdateWorkflowVersionRequest,
  UpdateWorkflowVersionRequestSchema,
  type WorkflowVersionDTO,
  WorkflowVersionDTOSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { BindingsService } from './bindings.service';
import { PublishService } from './publish.service';
import { UnpublishService } from './unpublish.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/**
 * Publish and table bindings (02 §3, Track D Task 5). Permissions are checked in the services: `publish_workflows` or
 * `can_publish` for publish and unpublish, `manage_tables` + `design_workflows` to bind, `manage_tables` to edit a binding.
 */
@Controller('v1')
export class BindingsController {
  constructor(
    private readonly publishing: PublishService,
    private readonly bindings: BindingsService,
    private readonly unpublishing: UnpublishService,
  ) {}

  /** POST /v1/workflow-versions/:id/publish: publish_workflows or can_publish → 200 WorkflowVersionDTO; 422 invalid_definition, 409 workflow_locked */
  @Contract({ response: WorkflowVersionDTOSchema })
  @Post('workflow-versions/:id/publish')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('workflow_version', 'id')
  publish(@Param('id') id: string): Promise<WorkflowVersionDTO> {
    return this.publishing.publish(tenantContext(), id);
  }

  /** POST /v1/workflow-versions/:id/unpublish: publish_workflows or can_publish → 200 UnpublishWorkflowVersionResult; 404 not_found, 409 conflict {reason: not_published | pointer_mismatch}, 422 validation_failed */
  @Contract({ body: UnpublishWorkflowVersionRequestSchema, response: UnpublishWorkflowVersionResultSchema })
  @Post('workflow-versions/:id/unpublish')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('workflow_version', 'id')
  unpublish(@Param('id') id: string, @Body(new ZodValidationPipe(UnpublishWorkflowVersionRequestSchema)) body: UnpublishWorkflowVersionRequest): Promise<UnpublishWorkflowVersionResult> {
    return this.unpublishing.unpublish(tenantContext(), id, body);
  }

  /** GET /v1/workflow-versions/:id/unpublish-preview: same permission, read only (a shared advisory lock, no write) → UnpublishPreview; do not poll */
  @Contract({ response: UnpublishPreviewSchema })
  @Get('workflow-versions/:id/unpublish-preview')
  @TenantFrom('workflow_version', 'id')
  unpublishPreview(@Param('id') id: string): Promise<UnpublishPreview> {
    return this.unpublishing.preview(tenantContext(), id);
  }

  /** PATCH /v1/workflow-versions/:id: design → 200 WorkflowVersionDTO (startChecks/startEffects of a draft); 409 workflow_locked, 422 invalid_definition */
  @Contract({ body: UpdateWorkflowVersionRequestSchema, response: WorkflowVersionDTOSchema })
  @Patch('workflow-versions/:id')
  @ConfigWrite()
  @TenantFrom('workflow_version', 'id')
  updateVersion(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateWorkflowVersionRequestSchema)) body: UpdateWorkflowVersionRequest): Promise<WorkflowVersionDTO> {
    return this.bindings.updateVersion(tenantContext(), id, body);
  }

  /** POST /v1/tables/:id/workflows: manage_tables + design_workflows → 201 TableWorkflowDTO; 409 duplicate_key, 422 invalid_definition */
  @Contract({ body: CreateBindingRequestSchema, response: TableWorkflowDTOSchema, status: 201 })
  @Post('tables/:id/workflows')
  @ConfigWrite()
  @TenantFrom('table', 'id')
  bind(@Param('id') id: string, @Body(new ZodValidationPipe(CreateBindingRequestSchema)) body: CreateBindingRequest): Promise<TableWorkflowDTO> {
    return this.bindings.create(tenantContext(), id, body);
  }

  /** PATCH /v1/table-workflows/:id: manage_tables → TableWorkflowDTO (also re-runs the status column sync); 422 invalid_definition */
  @Contract({ body: UpdateBindingRequestSchema, response: TableWorkflowDTOSchema })
  @Patch('table-workflows/:id')
  @ConfigWrite()
  @TenantFrom('table_workflow', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateBindingRequestSchema)) body: UpdateBindingRequest): Promise<TableWorkflowDTO> {
    return this.bindings.update(tenantContext(), id, body);
  }
}
