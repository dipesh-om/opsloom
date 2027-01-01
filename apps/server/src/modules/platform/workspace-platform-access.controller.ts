import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type AccessGrantDTO,
  AccessGrantDTOSchema,
  type HiddenColumnsDecisionRequest,
  HiddenColumnsDecisionRequestSchema,
  type Page,
  PageSchema,
  type RevokeAccessGrantRequest,
  RevokeAccessGrantRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { AllowWhenSuspended, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from '../workspace/audit-denied.interceptor';
import { RequirePermission } from '../workspace/require-permission';
import { WorkspacePlatformAccessService } from './workspace-platform-access.service';

const IdParam = new ZodValidationPipe(z.guid());
const ListQuerySchema = z.object({ before: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
type ListQuery = z.infer<typeof ListQuerySchema>;

/** The workspace's view of platform access (02 §12.4). Revoke and the hidden-columns decision are checked by the SQL helpers (owner, or `manage_workspace` for revoke). */
@Controller('v1/workspaces')
export class WorkspacePlatformAccessController {
  constructor(private readonly access: WorkspacePlatformAccessService) {}

  /** GET /v1/workspaces/:ws/platform-access: `view_audit` → Page<AccessGrantDTO>, newest first. */
  @Get(':ws/platform-access')
  @Contract({ query: ListQuerySchema, response: PageSchema(AccessGrantDTOSchema) })
  @TenantWorkspace()
  @AllowWhenSuspended()
  @RequirePermission('view_audit')
  list(@Query(new ZodValidationPipe(ListQuerySchema)) q: ListQuery): Promise<Page<AccessGrantDTO>> {
    return this.access.list(tenantContext(), q.before, q.limit);
  }

  /** POST /v1/workspaces/:ws/platform-access/:id/revoke: the owner or `manage_workspace` → AccessGrantDTO. */
  @Post(':ws/platform-access/:id/revoke')
  @HttpCode(200)
  @Contract({ body: RevokeAccessGrantRequestSchema, response: AccessGrantDTOSchema })
  @TenantWorkspace()
  @AllowWhenSuspended()
  @AuditDenied('platform_access.revoke')
  revoke(
    @Param('id', IdParam) id: string,
    @Body(new ZodValidationPipe(RevokeAccessGrantRequestSchema)) body: RevokeAccessGrantRequest,
  ): Promise<AccessGrantDTO> {
    return this.access.revoke(tenantContext(), id, body);
  }

  /** POST /v1/workspaces/:ws/platform-access/:id/hidden-columns: the workspace owner only → AccessGrantDTO; `not_pending`. */
  @Post(':ws/platform-access/:id/hidden-columns')
  @HttpCode(200)
  @Contract({ body: HiddenColumnsDecisionRequestSchema, response: AccessGrantDTOSchema })
  @TenantWorkspace()
  @AllowWhenSuspended()
  @AuditDenied('platform_access.hidden_columns')
  decide(
    @Param('id', IdParam) id: string,
    @Body(new ZodValidationPipe(HiddenColumnsDecisionRequestSchema)) body: HiddenColumnsDecisionRequest,
  ): Promise<AccessGrantDTO> {
    return this.access.decide(tenantContext(), id, body);
  }
}
