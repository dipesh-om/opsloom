import { Body, Controller, Delete, Get, HttpCode, Param, Put, Query } from '@nestjs/common';
import {
  type PlatformMemberDTO,
  PlatformMemberDTOSchema,
  type PlatformUserDTO,
  PlatformUserDTOSchema,
  PlatformUserLookupQuerySchema,
  type PlatformUserLookupQuery,
  type RemovePlatformMemberRequest,
  RemovePlatformMemberRequestSchema,
  type SetPlatformMemberRequest,
  SetPlatformMemberRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { PlatformMembersService } from './members.service';
import { platformContext } from './platform-context';
import { PlatformAuditDenied, PlatformRoute } from './platform-route.decorator';

// guid, not uuid: zod 4's uuid() enforces RFC version/variant bits, which the seed ids (and any id Postgres accepts) need not carry
const UserIdParam = new ZodValidationPipe(z.guid());

/** Platform members and the exact-email user lookup (02 §12.4). Writes are owner-only (`manage_platform_members`). */
@Controller('v1/platform')
export class PlatformMembersController {
  constructor(private readonly members: PlatformMembersService) {}

  /** GET /v1/platform/members: `view_platform` → PlatformMemberDTO[]. */
  @Get('members')
  @Contract({ response: z.array(PlatformMemberDTOSchema) })
  @PlatformRoute('view_platform', { action: 'members.list' })
  list(): Promise<PlatformMemberDTO[]> {
    return this.members.list(platformContext());
  }

  /** GET /v1/platform/users?email=: `manage_platform_members` → 0 or 1 PlatformUserDTO. No prefix search. */
  @Get('users')
  @Contract({ query: PlatformUserLookupQuerySchema, response: z.array(PlatformUserDTOSchema) })
  @PlatformRoute('manage_platform_members', { action: 'users.lookup' })
  @PlatformAuditDenied('users.lookup')
  lookup(@Query(new ZodValidationPipe(PlatformUserLookupQuerySchema)) q: PlatformUserLookupQuery): Promise<PlatformUserDTO[]> {
    return this.members.lookup(platformContext(), q.email);
  }

  /** PUT /v1/platform/members/:userId: owner only → PlatformMemberDTO; `not_found`, `last_platform_owner`. */
  @Put('members/:userId')
  @Contract({ body: SetPlatformMemberRequestSchema, response: PlatformMemberDTOSchema })
  @PlatformRoute('manage_platform_members', { action: 'members.set' })
  @PlatformAuditDenied('members.set')
  set(
    @Param('userId', UserIdParam) userId: string,
    @Body(new ZodValidationPipe(SetPlatformMemberRequestSchema)) body: SetPlatformMemberRequest,
  ): Promise<PlatformMemberDTO> {
    return this.members.set(platformContext(), userId, body);
  }

  /** DELETE /v1/platform/members/:userId: owner only → 204; `not_found`, `last_platform_owner`. */
  @Delete('members/:userId')
  @Contract({ body: RemovePlatformMemberRequestSchema, response: null, status: 204 })
  @HttpCode(204)
  @PlatformRoute('manage_platform_members', { action: 'members.remove' })
  @PlatformAuditDenied('members.remove')
  async remove(
    @Param('userId', UserIdParam) userId: string,
    @Body(new ZodValidationPipe(RemovePlatformMemberRequestSchema)) body: RemovePlatformMemberRequest,
  ): Promise<void> {
    await this.members.remove(platformContext(), userId, body);
  }
}
