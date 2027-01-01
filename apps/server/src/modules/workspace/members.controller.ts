import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import {
  type BulkMemberAttributesRequest,
  BulkMemberAttributesRequestSchema,
  type BulkMemberAttributesResult,
  BulkMemberAttributesResultSchema,
  type JoinableWorkspaceDTO,
  JoinableWorkspaceDTOSchema,
  type MemberDTO,
  MemberDTOSchema,
  type SetMemberStatusRequest,
  SetMemberStatusRequestSchema,
  type UpdateMemberRequest,
  UpdateMemberRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { AuditDenied } from './audit-denied.interceptor';
import { RefuseOwnerRolePipe } from './member-pipes';
import { MembersService } from './members.service';
import { RequirePermission } from './require-permission';

/** Members, suspension and domain join (02 §3 WorkspaceModule). */
@Controller('v1/workspaces')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  /**
   * GET /v1/workspaces/joinable: signed in → JoinableWorkspaceDTO[]. TenantGuard would not apply to this path anyway
   * (no tenant decorator). `WorkspacesController#get` also answers `GET /v1/workspaces/:ws`; MembersController is
   * registered first in WorkspaceModule so this literal route still wins over that param route (Nest/Express route
   * order, not specificity).
   */
  @Get('joinable')
  @Contract({ response: z.array(JoinableWorkspaceDTOSchema) })
  joinable(): Promise<JoinableWorkspaceDTO[]> {
    return this.members.joinable(requireUserActor());
  }

  /** POST /v1/workspaces/:ws/join: signed in, not yet a member (no TenantGuard) → 200 MemberDTO; `domain_not_allowed`, `suspended`. */
  @Post(':ws/join')
  @Contract({ response: MemberDTOSchema })
  @HttpCode(200)
  join(@Param('ws') ws: string): Promise<MemberDTO> {
    return this.members.join(requireUserActor(), ws);
  }

  /** GET /v1/workspaces/:ws/members: any member → MemberDTO[] (suspended members included, with their status). */
  @Get(':ws/members')
  @Contract({ response: z.array(MemberDTOSchema) })
  @TenantWorkspace()
  list(): Promise<MemberDTO[]> {
    return this.members.list(tenantContext());
  }

  /** PATCH /v1/workspaces/:ws/members/:userId: `manage_members` → MemberDTO. */
  /** POST /v1/workspaces/:ws/members/attributes/bulk (SP-REQ-1): `manage_members`; all or nothing; counts only in the answer. */
  @Post(':ws/members/attributes/bulk')
  @HttpCode(200)
  @Contract({ body: BulkMemberAttributesRequestSchema, response: BulkMemberAttributesResultSchema })
  @TenantWorkspace()
  @AuditDenied('member.attributes_bulk')
  @RequirePermission('manage_members')
  bulkAttributes(@Body(new ZodValidationPipe(BulkMemberAttributesRequestSchema)) body: BulkMemberAttributesRequest): Promise<BulkMemberAttributesResult> {
    return this.members.bulkAttributes(tenantContext(), body);
  }

  @Patch(':ws/members/:userId')
  @Contract({ body: UpdateMemberRequestSchema, response: MemberDTOSchema })
  @TenantWorkspace()
  @AuditDenied('member.update')
  @RequirePermission('manage_members')
  update(
    @Param('userId') userId: string,
    @Body(new RefuseOwnerRolePipe(), new ZodValidationPipe(UpdateMemberRequestSchema)) body: UpdateMemberRequest,
  ): Promise<MemberDTO> {
    return this.members.update(tenantContext(), userId, body);
  }

  /** POST /v1/workspaces/:ws/members/:userId/status: `manage_members` → 200 MemberDTO. */
  @Post(':ws/members/:userId/status')
  @Contract({ body: SetMemberStatusRequestSchema, response: MemberDTOSchema })
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('member.status')
  @RequirePermission('manage_members')
  setStatus(@Param('userId') userId: string, @Body(new ZodValidationPipe(SetMemberStatusRequestSchema)) body: SetMemberStatusRequest): Promise<MemberDTO> {
    return this.members.setStatus(tenantContext(), userId, body.status);
  }

  /** POST /v1/workspaces/:ws/members/:userId/password-reset-link: `manage_members`, only without mail → { link } to hand over. */
  @Post(':ws/members/:userId/password-reset-link')
  @Contract({ response: z.object({ link: z.string() }) })
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('member.password_reset_link')
  @RequirePermission('manage_members')
  passwordResetLink(@Param('userId') userId: string): Promise<{ link: string }> {
    return this.members.passwordResetLink(tenantContext(), userId);
  }

  /** DELETE /v1/workspaces/:ws/members/:userId: self (not the owner) or `manage_members` → 204. */
  @Delete(':ws/members/:userId')
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantWorkspace()
  @AuditDenied('member.remove')
  async remove(@Param('userId') userId: string): Promise<void> {
    await this.members.remove(tenantContext(), userId);
  }
}
