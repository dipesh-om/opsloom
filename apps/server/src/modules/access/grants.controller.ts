// Table, column and module access grants (02-interfaces.md §3 AccessModule; track-k-access-workspace.md Task 11).
// All routes need `manage_access`; writes are audited `access.table` / `access.column` / `access.module`, and a
// refusal (missing permission or rule 7's `not_grantable`) is audited as `denied.access.*` by the global
// `AuditDeniedInterceptor` (WorkspaceModule).
import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import {
  type ColumnAccess,
  type ColumnAccessInput,
  ColumnAccessInputSchema,
  ColumnAccessSchema,
  type ModuleAccessGrant,
  type ModuleAccessGrantInput,
  ModuleAccessGrantInputSchema,
  ModuleAccessGrantSchema,
  type TableAccessDTO,
  TableAccessDTOSchema,
  type TableAccessGrant,
  type TableAccessGrantInput,
  TableAccessGrantInputSchema,
  TableAccessGrantSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from '../workspace/audit-denied.interceptor';
import { RequirePermission } from '../workspace/require-permission';
import { GrantsService } from './grants.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

const ColumnAccessInputListSchema = z.array(ColumnAccessInputSchema);

/** `GET/PUT/DELETE /v1/tables/:id/access…` (02 §3 AccessModule; Task 11). */
@Controller('v1/tables')
export class TableAccessController {
  constructor(private readonly grants: GrantsService) {}

  @Get(':id/access')
  @Contract({ response: TableAccessDTOSchema })
  @TenantFrom('table', 'id')
  @RequirePermission('manage_access')
  getAccess(@Param('id') id: string): Promise<TableAccessDTO> {
    return this.grants.getTableAccess(tenantContext(), id);
  }

  @Put(':id/access/:roleKey')
  @ConfigWrite()
  @Contract({ body: TableAccessGrantInputSchema, response: TableAccessGrantSchema })
  @TenantFrom('table', 'id')
  @AuditDenied('access.table')
  @RequirePermission('manage_access')
  putGrant(
    @Param('id') id: string,
    @Param('roleKey') roleKey: string,
    @Body(new ZodValidationPipe(TableAccessGrantInputSchema)) body: TableAccessGrantInput,
  ): Promise<TableAccessGrant> {
    return this.grants.putTableGrant(tenantContext(), id, roleKey, body);
  }

  @Delete(':id/access/:roleKey')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('table', 'id')
  @AuditDenied('access.table')
  @RequirePermission('manage_access')
  async deleteGrant(@Param('id') id: string, @Param('roleKey') roleKey: string): Promise<void> {
    await this.grants.deleteTableGrant(tenantContext(), id, roleKey);
  }

  @Put(':id/column-access')
  @ConfigWrite()
  @Contract({ body: ColumnAccessInputListSchema, response: z.array(ColumnAccessSchema) })
  @TenantFrom('table', 'id')
  @AuditDenied('access.column')
  @RequirePermission('manage_access')
  putColumnAccess(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ColumnAccessInputListSchema)) body: ColumnAccessInput[],
  ): Promise<ColumnAccess[]> {
    return this.grants.putColumnAccess(tenantContext(), id, body);
  }
}

/** `GET/PUT /v1/modules/:id/access…` (02 §3 AccessModule; Task 11; F-P3). */
@Controller('v1/modules')
export class ModuleAccessController {
  constructor(private readonly grants: GrantsService) {}

  @Get(':id/access')
  @Contract({ response: z.array(ModuleAccessGrantSchema) })
  @TenantFrom('module', 'id')
  @RequirePermission('manage_access')
  getAccess(@Param('id') id: string): Promise<ModuleAccessGrant[]> {
    return this.grants.getModuleAccess(tenantContext(), id);
  }

  @Put(':id/access/:roleKey')
  @ConfigWrite()
  @Contract({ body: ModuleAccessGrantInputSchema, response: ModuleAccessGrantSchema })
  @TenantFrom('module', 'id')
  @AuditDenied('access.module')
  @RequirePermission('manage_access')
  putGrant(
    @Param('id') id: string,
    @Param('roleKey') roleKey: string,
    @Body(new ZodValidationPipe(ModuleAccessGrantInputSchema)) body: ModuleAccessGrantInput,
  ): Promise<ModuleAccessGrant> {
    return this.grants.putModuleGrant(tenantContext(), id, roleKey, body);
  }
}
