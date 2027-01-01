import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import {
  type NotificationTemplate,
  type NotificationTemplateCreate,
  NotificationTemplateCreateSchema,
  type NotificationTemplateDetail,
  NotificationTemplateDetailSchema,
  NotificationTemplateSchema,
  type TemplateDraftInput,
  TemplateDraftInputSchema,
  type TemplateRenderRequest,
  TemplateRenderRequestSchema,
  type TemplateRenderResult,
  TemplateRenderResultSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { NotificationTemplatesService } from './templates.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/** CE-I1 versioned notification templates. Workspace-scoped routes; the permission rules live in the service. */
@Controller('v1')
export class NotificationTemplatesController {
  constructor(private readonly templates: NotificationTemplatesService) {}

  /** GET /v1/workspaces/:ws/notification-templates: member → NotificationTemplate[] */
  @Contract({ response: z.array(NotificationTemplateSchema) })
  @Get('workspaces/:ws/notification-templates')
  @TenantWorkspace()
  list(): Promise<NotificationTemplate[]> {
    return this.templates.list(tenantContext());
  }

  /** POST …/notification-templates: manage_integrations → 201 detail (draft v1); 409 duplicate_key, 422 */
  @Contract({ body: NotificationTemplateCreateSchema, response: NotificationTemplateDetailSchema, status: 201 })
  @Post('workspaces/:ws/notification-templates')
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(NotificationTemplateCreateSchema)) body: NotificationTemplateCreate): Promise<NotificationTemplateDetail> {
    return this.templates.create(tenantContext(), body);
  }

  /** GET …/notification-templates/:id: member → detail with every version */
  @Contract({ response: NotificationTemplateDetailSchema })
  @Get('workspaces/:ws/notification-templates/:id')
  @TenantWorkspace()
  get(@Param('id') id: string): Promise<NotificationTemplateDetail> {
    return this.templates.get(tenantContext(), id);
  }

  /** PUT …/:id/draft: manage_integrations, replaces the draft (or opens the next version) */
  @Contract({ body: TemplateDraftInputSchema, response: NotificationTemplateDetailSchema })
  @Put('workspaces/:ws/notification-templates/:id/draft')
  @ConfigWrite()
  @TenantWorkspace()
  saveDraft(@Param('id') id: string, @Body(new ZodValidationPipe(TemplateDraftInputSchema)) body: TemplateDraftInput): Promise<NotificationTemplateDetail> {
    return this.templates.saveDraft(tenantContext(), id, body);
  }

  /** POST …/:id/publish: manage_integrations; 409 conflict when there is no draft */
  @Contract({ response: NotificationTemplateDetailSchema, status: 201 })
  @Post('workspaces/:ws/notification-templates/:id/publish')
  @ConfigWrite()
  @TenantWorkspace()
  publish(@Param('id') id: string): Promise<NotificationTemplateDetail> {
    return this.templates.publish(tenantContext(), id);
  }

  /** POST …/:id/render: member renders the published version; a draft or retired `versionNo` needs manage_integrations */
  @Contract({ body: TemplateRenderRequestSchema, response: TemplateRenderResultSchema, status: 200 })
  @Post('workspaces/:ws/notification-templates/:id/render')
  @HttpCode(200)
  @TenantWorkspace()
  render(@Param('id') id: string, @Body(new ZodValidationPipe(TemplateRenderRequestSchema)) body: TemplateRenderRequest): Promise<TemplateRenderResult> {
    return this.templates.render(tenantContext(), id, body);
  }

  /** DELETE …/:id: manage_integrations → 204 (every version goes with it) */
  @Contract({ response: null, status: 204 })
  @Delete('workspaces/:ws/notification-templates/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantWorkspace()
  async remove(@Param('id') id: string): Promise<void> {
    await this.templates.delete(tenantContext(), id);
  }
}
