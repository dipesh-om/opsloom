import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { type HostChallengeDTO, HostChallengeDTOSchema } from '@wb/types';
import { Contract } from '../../common/contract';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from './audit-denied.interceptor';
import { BrandingHostService } from './branding-host.service';
import { RequirePermission } from './require-permission';

/** Custom login host verification (CE-A2): `manage_workspace`. See `BrandingHostService`. */
@Controller('v1/workspaces/:ws/branding/host')
export class BrandingHostController {
  constructor(private readonly host: BrandingHostService) {}

  /** GET: the DNS TXT record to publish; `not_found` when no host is set. */
  @Get()
  @Contract({ response: HostChallengeDTOSchema })
  @TenantWorkspace()
  @AuditDenied('workspace.branding_host_challenge')
  @RequirePermission('manage_workspace')
  challenge(): Promise<HostChallengeDTO> {
    return this.host.challenge(tenantContext());
  }

  /** POST verify: 200 verified; `host_unverified`, `host_taken`, `conflict`, `rate_limited`. */
  @Post('verify')
  @HttpCode(200)
  @Contract({ response: HostChallengeDTOSchema })
  @TenantWorkspace()
  @AuditDenied('workspace.branding_host_verify')
  @RequirePermission('manage_workspace')
  verify(): Promise<HostChallengeDTO> {
    return this.host.verify(tenantContext());
  }
}
