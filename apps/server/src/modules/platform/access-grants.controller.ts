import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type AccessGrantDTO,
  AccessGrantDTOSchema,
  type AccessGrantsQuery,
  AccessGrantsQuerySchema,
  type CreateAccessGrantRequest,
  CreateAccessGrantRequestSchema,
  type Page,
  PageSchema,
  type RevokeAccessGrantRequest,
  RevokeAccessGrantRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { AccessGrantsService } from './access-grants.service';
import { platformContext } from './platform-context';
import { PlatformAuditDenied, PlatformRoute } from './platform-route.decorator';

const IdParam = new ZodValidationPipe(z.guid());

/** Break-glass grants, platform side (02 §12.4). Creating needs `request_break_glass` (platform admin or owner) and MFA when required. */
@Controller('v1/platform')
export class AccessGrantsController {
  constructor(private readonly grants: AccessGrantsService) {}

  /** POST /v1/platform/workspaces/:id/access-grants → AccessGrantDTO; `grant_active`, `workspace_deleting`, `not_found`. */
  @Post('workspaces/:id/access-grants')
  @HttpCode(200)
  @Contract({ body: CreateAccessGrantRequestSchema, response: AccessGrantDTOSchema })
  @PlatformRoute('request_break_glass', { action: 'access_grants.create' })
  @PlatformAuditDenied('access_grants.create')
  create(
    @Param('id', IdParam) id: string,
    @Body(new ZodValidationPipe(CreateAccessGrantRequestSchema)) body: CreateAccessGrantRequest,
  ): Promise<AccessGrantDTO> {
    return this.grants.create(platformContext(), id, body);
  }

  /** GET /v1/platform/access-grants: `view_platform` → Page<AccessGrantDTO>, newest first. */
  @Get('access-grants')
  @Contract({ query: AccessGrantsQuerySchema, response: PageSchema(AccessGrantDTOSchema) })
  @PlatformRoute('view_platform', { action: 'access_grants.list' })
  list(@Query(new ZodValidationPipe(AccessGrantsQuerySchema)) q: AccessGrantsQuery): Promise<Page<AccessGrantDTO>> {
    return this.grants.list(platformContext(), q);
  }

  /** POST /v1/platform/access-grants/:id/revoke → AccessGrantDTO; the holder or a platform admin. */
  @Post('access-grants/:id/revoke')
  @HttpCode(200)
  @Contract({ body: RevokeAccessGrantRequestSchema, response: AccessGrantDTOSchema })
  @PlatformRoute('request_break_glass', { action: 'access_grants.revoke' })
  @PlatformAuditDenied('access_grants.revoke')
  revoke(
    @Param('id', IdParam) id: string,
    @Body(new ZodValidationPipe(RevokeAccessGrantRequestSchema)) body: RevokeAccessGrantRequest,
  ): Promise<AccessGrantDTO> {
    return this.grants.revoke(platformContext(), id, body);
  }

  /** POST /v1/platform/access-grants/:id/request-hidden → AccessGrantDTO; the holder only (anyone else: `not_found`). */
  @Post('access-grants/:id/request-hidden')
  @HttpCode(200)
  @Contract({ response: AccessGrantDTOSchema })
  @PlatformRoute('request_break_glass', { action: 'access_grants.request_hidden' })
  @PlatformAuditDenied('access_grants.request_hidden')
  requestHidden(@Param('id', IdParam) id: string): Promise<AccessGrantDTO> {
    return this.grants.requestHidden(platformContext(), id);
  }
}
