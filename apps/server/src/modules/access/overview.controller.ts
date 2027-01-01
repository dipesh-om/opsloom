import { Controller, Get } from '@nestjs/common';
import { type AccessOverviewDTO, AccessOverviewDTOSchema } from '@wb/types';
import { Contract } from '../../common/contract';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { RequirePermission } from '../workspace/require-permission';
import { GrantsService } from './grants.service';
import { WorkflowAccessService } from './workflow-access.service';

/**
 * SP1-08c `GET /v1/workspaces/:ws/access-overview`: every module, table and workflow grant of the workspace in one read, for
 * Settings > Access overview (one request instead of one per object). The rows are exactly those of the per-object reads
 * (`GET /v1/modules|tables|workflows/:id/access`); `manage_access`, as they need. The size is roles x objects at most.
 */
@Controller('v1')
export class AccessOverviewController {
  constructor(
    private readonly grants: GrantsService,
    private readonly workflows: WorkflowAccessService,
  ) {}

  @Get('workspaces/:ws/access-overview')
  @Contract({ response: AccessOverviewDTOSchema })
  @TenantWorkspace()
  @RequirePermission('manage_access')
  async overview(): Promise<AccessOverviewDTO> {
    const ctx = tenantContext();
    const [{ moduleGrants, tableGrants }, workflowGrants, hubScopes] = await Promise.all([this.grants.allGrants(ctx), this.workflows.allWorkflowGrants(ctx), this.workflows.allHubScopes(ctx)]);
    return { moduleGrants, tableGrants, workflowGrants, hubScopes };
  }
}
