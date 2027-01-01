import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import type { RoleDTO } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RoleDTOSchema } from '@wb/types';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from './audit-denied.interceptor';
import { RequirePermission } from './require-permission';
import { RolesService, type UpsertRoleBody, UpsertRoleBodySchema } from './roles.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** Roles and the permission catalog (02 §3 WorkspaceModule; plan Task 7). */
@Controller('v1/workspaces')
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  /** GET /v1/workspaces/:ws/roles: any member → RoleDTO[] by position. */
  @Get(':ws/roles')
  @Contract({ response: z.array(RoleDTOSchema) })
  @TenantWorkspace()
  list(): Promise<RoleDTO[]> {
    return this.roles.list(tenantContext());
  }

  /** PUT /v1/workspaces/:ws/roles/:key: `manage_roles` → RoleDTO; `unknown_permission`, `not_grantable`, `system_role`, `invalid_key`. */
  @Put(':ws/roles/:key')
  @ConfigWrite()
  @Contract({ body: UpsertRoleBodySchema, response: RoleDTOSchema })
  @TenantWorkspace()
  @AuditDenied('role.upsert')
  @RequirePermission('manage_roles')
  upsert(@Param('key') key: string, @Body(new ZodValidationPipe(UpsertRoleBodySchema)) body: UpsertRoleBody): Promise<RoleDTO> {
    return this.roles.upsert(tenantContext(), key, body);
  }

  /** DELETE /v1/workspaces/:ws/roles/:key: `manage_roles` → 204; `role_in_use`, `system_role`, `not_grantable`. */
  @Delete(':ws/roles/:key')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantWorkspace()
  @AuditDenied('role.delete')
  @RequirePermission('manage_roles')
  async remove(@Param('key') key: string): Promise<void> {
    await this.roles.remove(tenantContext(), key);
  }
}
