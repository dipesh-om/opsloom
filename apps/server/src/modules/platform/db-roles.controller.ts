import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type DbRoleActionRequest,
  DbRoleActionRequestSchema,
  type DbRoleActionResultDTO,
  DbRoleActionResultDTOSchema,
  type DbRoleRecreateRequest,
  DbRoleRecreateRequestSchema,
  type DbRolesQuery,
  DbRolesQuerySchema,
  type Page,
  PageSchema,
  type WorkspaceDbRoleDetailDTO,
  WorkspaceDbRoleDetailDTOSchema,
  type WorkspaceDbRoleHealthDTO,
  WorkspaceDbRoleHealthDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { PlatformError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { DbRolesService } from './db-roles.service';
import { roleName } from './db-roles.logic';
import { platformContext } from './platform-context';
import { PlatformAuditDenied, PlatformRoute } from './platform-route.decorator';

const IdParam = new ZodValidationPipe(z.guid());

/**
 * Per-workspace database roles (Track X2, D7): the console's list and detail, and the check, resync and recreate-role
 * actions. The workspace id is the only input that selects anything; role and schema names are derived from it server-side.
 */
@Controller('v1/platform/db-roles')
export class PlatformDbRolesController {
  constructor(private readonly roles: DbRolesService) {}

  /** GET /v1/platform/db-roles: `view_platform` → Page<WorkspaceDbRoleHealthDTO> (last stored health; `status=unhealthy` = drifted, missing or error). */
  @Get()
  @Contract({ query: DbRolesQuerySchema, response: PageSchema(WorkspaceDbRoleHealthDTOSchema) })
  @PlatformRoute('view_platform', { action: 'db_roles.list' })
  list(@Query(new ZodValidationPipe(DbRolesQuerySchema)) q: DbRolesQuery): Promise<Page<WorkspaceDbRoleHealthDTO>> {
    return this.roles.list(platformContext(), q);
  }

  /** GET /v1/platform/db-roles/:id: `view_platform` → live grants per table against the expected ones, last 20 role audit entries. */
  @Get(':id')
  @Contract({ response: WorkspaceDbRoleDetailDTOSchema })
  @PlatformRoute('view_platform', { action: 'db_roles.get' })
  detail(@Param('id', IdParam) id: string): Promise<WorkspaceDbRoleDetailDTO> {
    return this.roles.detail(platformContext(), id);
  }

  /** POST /v1/platform/db-roles/:id/check: `manage_db_roles`; reads the catalog, stores and audits the verdict, changes no grant. */
  @Post(':id/check')
  @HttpCode(200)
  @Contract({ body: DbRoleActionRequestSchema, response: DbRoleActionResultDTOSchema })
  @PlatformRoute('manage_db_roles', { action: 'db_roles.check' })
  @PlatformAuditDenied('db_roles.check')
  check(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(DbRoleActionRequestSchema)) body: DbRoleActionRequest): Promise<DbRoleActionResultDTO> {
    return this.roles.check(platformContext(), id, body.reason);
  }

  /** POST /v1/platform/db-roles/:id/resync: `manage_db_roles`; re-grants the expected privileges, revokes the stray ones; `conflict` when the role is missing. */
  @Post(':id/resync')
  @HttpCode(200)
  @Contract({ body: DbRoleActionRequestSchema, response: DbRoleActionResultDTOSchema })
  @PlatformRoute('manage_db_roles', { action: 'db_roles.resync' })
  @PlatformAuditDenied('db_roles.resync')
  resync(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(DbRoleActionRequestSchema)) body: DbRoleActionRequest): Promise<DbRoleActionResultDTO> {
    return this.roles.resync(platformContext(), id, body.reason);
  }

  /** POST /v1/platform/db-roles/:id/recreate-role: `manage_db_roles` + `confirmRole` = the role name; creates a missing role and resyncs. */
  @Post(':id/recreate-role')
  @HttpCode(200)
  @Contract({ body: DbRoleRecreateRequestSchema, response: DbRoleActionResultDTOSchema })
  @PlatformRoute('manage_db_roles', { action: 'db_roles.recreate' })
  @PlatformAuditDenied('db_roles.recreate')
  recreate(@Param('id', IdParam) id: string, @Body(new ZodValidationPipe(DbRoleRecreateRequestSchema)) body: DbRoleRecreateRequest): Promise<DbRoleActionResultDTO> {
    if (body.confirmRole !== roleName(id)) throw new PlatformError('bad_request', 'confirmRole must be the role name');
    return this.roles.recreate(platformContext(), id, body.reason);
  }
}
