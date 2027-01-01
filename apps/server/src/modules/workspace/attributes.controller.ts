import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import {
  type AttributeDefinitionDTO,
  AttributeDefinitionDTOSchema,
  type UpsertAttributeRequest,
  UpsertAttributeRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AttributesService } from './attributes.service';
import { AuditDenied } from './audit-denied.interceptor';
import { RequirePermission } from './require-permission';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** Member attribute definitions (02 §3 WorkspaceModule; plan Task 7). */
@Controller('v1/workspaces')
export class AttributesController {
  constructor(private readonly attributes: AttributesService) {}

  /** GET /v1/workspaces/:ws/attributes: any member → AttributeDefinitionDTO[] by position. */
  @Get(':ws/attributes')
  @Contract({ response: z.array(AttributeDefinitionDTOSchema) })
  @TenantWorkspace()
  list(): Promise<AttributeDefinitionDTO[]> {
    return this.attributes.list(tenantContext());
  }

  /** PUT /v1/workspaces/:ws/attributes/:key: `manage_roles` → AttributeDefinitionDTO; `invalid_key`. */
  @Put(':ws/attributes/:key')
  @ConfigWrite()
  @Contract({ body: UpsertAttributeRequestSchema, response: AttributeDefinitionDTOSchema })
  @TenantWorkspace()
  @AuditDenied('attribute.upsert')
  @RequirePermission('manage_roles')
  upsert(@Param('key') key: string, @Body(new ZodValidationPipe(UpsertAttributeRequestSchema)) body: UpsertAttributeRequest): Promise<AttributeDefinitionDTO> {
    return this.attributes.upsert(tenantContext(), key, body);
  }

  /** DELETE /v1/workspaces/:ws/attributes/:key: `manage_roles` → 204; `attribute_in_use`. */
  @Delete(':ws/attributes/:key')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantWorkspace()
  @AuditDenied('attribute.delete')
  @RequirePermission('manage_roles')
  async remove(@Param('key') key: string): Promise<void> {
    await this.attributes.remove(tenantContext(), key);
  }
}
