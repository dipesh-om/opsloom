import { Controller, Get, Param } from '@nestjs/common';
import { type PlatformLimitsDTO, PlatformLimitsDTOSchema, type WorkspaceLimitsDTO, WorkspaceLimitsDTOSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { PlatformLimitsService } from './limits.service';
import { platformContext } from './platform-context';
import { PlatformRoute } from './platform-route.decorator';

const IdParam = new ZodValidationPipe(z.guid());

/** Read-only limits viewer (SP1-04). Every platform role may read it; no route here changes a limit. */
@Controller('v1/platform/limits')
export class PlatformLimitsController {
  constructor(private readonly limits: PlatformLimitsService) {}

  /** GET /v1/platform/limits: `view_platform` → effective rate-limit and job settings, and the newest 429s of this API instance. */
  @Get()
  @Contract({ response: PlatformLimitsDTOSchema })
  @PlatformRoute('view_platform', { action: 'limits.get' })
  overview(): PlatformLimitsDTO {
    return this.limits.overview();
  }

  /** GET /v1/platform/limits/workspaces/:id: `view_platform` → the workspace's buckets with their current fill (lowest first). */
  @Get('workspaces/:id')
  @Contract({ response: WorkspaceLimitsDTOSchema })
  @PlatformRoute('view_platform', { action: 'limits.workspace' })
  workspace(@Param('id', IdParam) id: string): Promise<WorkspaceLimitsDTO> {
    return this.limits.workspace(platformContext(), id);
  }
}
