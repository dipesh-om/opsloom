import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type AcceptInvitationResultDTO,
  AcceptInvitationResultDTOSchema,
  type CreateInvitationResultDTO,
  CreateInvitationResultDTOSchema,
  type CreateInvitationsRequest,
  CreateInvitationsRequestSchema,
  type InvitationDTO,
  InvitationDTOSchema,
  type InvitationPreviewDTO,
  InvitationPreviewDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { Public } from '../../common/decorators';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { AuditDenied } from './audit-denied.interceptor';
import { InvitationsService } from './invitations.service';
import { MAX_INVITE_EMAILS, NormalizeInviteEmailsPipe, RefuseOwnerRolePipe } from './member-pipes';
import { RequirePermission } from './require-permission';

/** The frozen request plus the 50-email cap (the emails are already trimmed, lower-cased and de-duplicated). */
const CreateInvitationsBody = CreateInvitationsRequestSchema.refine((b) => b.emails.length + b.phones.length <= MAX_INVITE_EMAILS, {
  path: ['emails'],
  message: `At most ${MAX_INVITE_EMAILS} emails at once`,
});

/**
 * Invitations (02 §3 WorkspaceModule). Rate limits (create + resend 20/min per caller and 200 invitations/hour per
 * workspace; preview + accept 30/min per IP) are declared through N's `@RateLimit` when N merges (03 "Track K notes").
 */
@Controller('v1')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  /** GET /v1/workspaces/:ws/invitations: `invite_members` → InvitationDTO[]. */
  @Get('workspaces/:ws/invitations')
  @Contract({ response: z.array(InvitationDTOSchema) })
  @TenantWorkspace()
  @RequirePermission('invite_members')
  list(): Promise<InvitationDTO[]> {
    return this.invitations.list(tenantContext());
  }

  /** POST /v1/workspaces/:ws/invitations: `invite_members` → 201 CreateInvitationResultDTO[] (all-or-nothing). */
  @Post('workspaces/:ws/invitations')
  @Contract({ body: CreateInvitationsRequestSchema, response: z.array(CreateInvitationResultDTOSchema), status: 201 })
  @TenantWorkspace()
  @AuditDenied('invitation.create')
  @RequirePermission('invite_members')
  create(
    @Body(new RefuseOwnerRolePipe(), new NormalizeInviteEmailsPipe(), new ZodValidationPipe(CreateInvitationsBody)) body: CreateInvitationsRequest,
  ): Promise<CreateInvitationResultDTO[]> {
    return this.invitations.create(tenantContext(), body);
  }

  /** POST /v1/workspaces/:ws/invitations/:id/revoke: `invite_members` → 200 InvitationDTO; `not_pending`. */
  @Post('workspaces/:ws/invitations/:id/revoke')
  @Contract({ response: InvitationDTOSchema })
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('invitation.revoke')
  @RequirePermission('invite_members')
  revoke(@Param('id') id: string): Promise<InvitationDTO> {
    return this.invitations.revoke(tenantContext(), id);
  }

  /** POST /v1/workspaces/:ws/invitations/:id/resend: `invite_members` → 200 CreateInvitationResultDTO; `not_pending`. */
  @Post('workspaces/:ws/invitations/:id/resend')
  @Contract({ response: CreateInvitationResultDTOSchema })
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('invitation.resend')
  @RequirePermission('invite_members')
  resend(@Param('id') id: string): Promise<CreateInvitationResultDTO> {
    return this.invitations.resend(tenantContext(), id);
  }

  /** GET /v1/invitations/:token: public → InvitationPreviewDTO (no ids); `not_found`. */
  @Get('invitations/:token')
  @Contract({ response: InvitationPreviewDTOSchema })
  @Public()
  preview(@Param('token') token: string): Promise<InvitationPreviewDTO> {
    return this.invitations.preview(token);
  }

  /** POST /v1/invitations/:token/accept: signed in (no TenantGuard) → 200 AcceptInvitationResultDTO. */
  @Post('invitations/:token/accept')
  @Contract({ response: AcceptInvitationResultDTOSchema })
  @HttpCode(200)
  accept(@Param('token') token: string): Promise<AcceptInvitationResultDTO> {
    return this.invitations.accept(requireUserActor(), token);
  }
}
