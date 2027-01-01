import { Body, Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import {
  type CreateWorkspaceRequest,
  CreateWorkspaceRequestSchema,
  type OwnerDeleteWorkspaceRequest,
  OwnerDeleteWorkspaceRequestSchema,
  type OwnerDeleteWorkspaceResult,
  OwnerDeleteWorkspaceResultSchema,
  type TransferOwnershipRequest,
  TransferOwnershipRequestSchema,
  type UpdateWorkspaceRequest,
  UpdateWorkspaceRequestSchema,
  type WorkspaceDTO,
  WorkspaceDTOSchema,
  type MeDTO,
  MeDTOSchema,
  type MfaPolicyDTO,
  MfaPolicyDTOSchema,
  type WorkspaceQuotasDTO,
  WorkspaceQuotasDTOSchema,
  type WorkspaceSummaryDTO,
  WorkspaceSummaryDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { getRequestContext } from '../../common/request-context';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { AllowWhenSuspended, AllowWithoutSecondFactor, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { AuditDenied } from './audit-denied.interceptor';
import { RequirePermission } from './require-permission';
import { UpdateWorkspaceBodySchema, WorkspacesService } from './workspaces.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** Workspaces: list, `me`, writes and quotas (02 §3 WorkspaceModule). */
@Controller('v1/workspaces')
export class WorkspacesController {
  constructor(private readonly workspaces: WorkspacesService) {}

  /** GET /v1/workspaces (W0): signed in → WorkspaceSummaryDTO[] */
  @Get()
  @Contract({ response: z.array(WorkspaceSummaryDTOSchema) })
  list(): Promise<WorkspaceSummaryDTO[]> {
    return this.workspaces.list(requireUserActor(), getRequestContext().requestId);
  }

  /** GET /v1/workspaces/:ws/me (W0): member → MeDTO */
  @Get(':ws/me')
  @TenantWorkspace()
  @AllowWhenSuspended()
  @AllowWithoutSecondFactor()
  @Contract({ response: MeDTOSchema })
  me(): Promise<MeDTO> {
    return this.workspaces.me(tenantContext());
  }

  /** POST /v1/workspaces: signed in → 201 WorkspaceDTO (the caller becomes the owner). */
  @Post()
  @Contract({ body: CreateWorkspaceRequestSchema, response: WorkspaceDTOSchema, status: 201 })
  create(@Body(new ZodValidationPipe(CreateWorkspaceRequestSchema)) body: CreateWorkspaceRequest): Promise<WorkspaceDTO> {
    return this.workspaces.create(requireUserActor(), body.name);
  }

  /**
   * GET /v1/workspaces/:ws: any active member (id or slug) → WorkspaceDTO (incl. `settings`); `not_found`.
   * Human decision 2026-09-28. Registered after MembersController in WorkspaceModule so `GET /v1/workspaces/joinable`
   * still resolves to the joinable route (Nest/Express match same-method routes in registration order, not by
   * specificity).
   */
  @Get(':ws')
  @Contract({ response: WorkspaceDTOSchema })
  @TenantWorkspace()
  get(): Promise<WorkspaceDTO> {
    return this.workspaces.get(tenantContext());
  }

  /** GET /v1/workspaces/:ws/mfa-policy (SP1-01c): `manage_workspace` or `manage_members` → MfaPolicyDTO. */
  @Get(':ws/mfa-policy')
  @Contract({ response: MfaPolicyDTOSchema })
  @TenantWorkspace()
  mfaPolicy(): Promise<MfaPolicyDTO> {
    return this.workspaces.mfaPolicy(tenantContext());
  }

  /** PATCH /v1/workspaces/:ws: `manage_workspace` → WorkspaceDTO; `not_grantable`, `slug_taken`. */
  @Patch(':ws')
  @ConfigWrite()
  @Contract({ body: UpdateWorkspaceRequestSchema, response: WorkspaceDTOSchema })
  @TenantWorkspace()
  @AuditDenied('workspace.update')
  @RequirePermission('manage_workspace')
  update(@Body(new ZodValidationPipe(UpdateWorkspaceBodySchema)) body: UpdateWorkspaceRequest): Promise<WorkspaceDTO> {
    return this.workspaces.update(tenantContext(), body);
  }

  /** POST /v1/workspaces/:ws/transfer-ownership: owner → 200 WorkspaceDTO; `forbidden`, `not_active_member`. */
  @Post(':ws/transfer-ownership')
  @Contract({ body: TransferOwnershipRequestSchema, response: WorkspaceDTOSchema })
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('workspace.transfer')
  transfer(@Body(new ZodValidationPipe(TransferOwnershipRequestSchema)) body: TransferOwnershipRequest): Promise<WorkspaceDTO> {
    return this.workspaces.transferOwnership(tenantContext(), body.userId);
  }

  /** POST /v1/workspaces/:ws/delete: owner (a user, never an API key) → 200 {id, status: 'deleting', revokedKeys}; `forbidden`, `confirmation_mismatch`, 409 `conflict` {reason: workspace_not_active | runs_active}. */
  @Post(':ws/delete')
  @Contract({ body: OwnerDeleteWorkspaceRequestSchema, response: OwnerDeleteWorkspaceResultSchema })
  @HttpCode(200)
  @TenantWorkspace()
  @AuditDenied('workspace.owner_delete')
  ownerDelete(@Body(new ZodValidationPipe(OwnerDeleteWorkspaceRequestSchema)) body: OwnerDeleteWorkspaceRequest): Promise<OwnerDeleteWorkspaceResult> {
    return this.workspaces.ownerDelete(tenantContext(), body);
  }

  /** GET /v1/workspaces/:ws/quotas: `manage_workspace` → WorkspaceQuotasDTO (F-P4). Reads are not `@AuditDenied`. */
  @Get(':ws/quotas')
  @Contract({ response: WorkspaceQuotasDTOSchema })
  @TenantWorkspace()
  @RequirePermission('manage_workspace')
  quotas(): Promise<WorkspaceQuotasDTO> {
    return this.workspaces.quotas(tenantContext());
  }
}
