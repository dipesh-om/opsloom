import { Controller, Get, Inject, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { Public } from '../../common/decorators';
import { PlatformError } from '../../common/errors';
import { ENV, type Env } from '../../config/env';
import { DeploymentLimiter } from './deployment.limiter';

export const DeploymentDTOSchema = z.strictObject({ role: z.enum(['dev', 'staging', 'production']) });
export type DeploymentDTO = z.infer<typeof DeploymentDTOSchema>;

/**
 * `GET /v1/platform/deployment` (public, MIG1-T8): which deployment this server is, from `WB_DEPLOYMENT_ROLE` (unset is `dev`; a value that is not
 * one of the three stops the boot). `migrate-kit` reads it and writes only to `staging`. The reply is the role and nothing else (no version, host,
 * region or counts). It is the one public route under `/v1/platform`; `assertPlatformRoutes` allows exactly this method and path.
 */
@Controller('v1/platform')
export class PlatformDeploymentController {
  constructor(
    @Inject(ENV) private readonly env: Pick<Env, 'WB_DEPLOYMENT_ROLE'>,
    private readonly limiter: DeploymentLimiter,
  ) {}

  @Get('deployment')
  @Public()
  @Contract({ response: DeploymentDTOSchema })
  deployment(@Req() req: Request): DeploymentDTO {
    const wait = this.limiter.take(req.ip ?? req.socket.remoteAddress ?? 'unknown'); // per client address, 60 a minute
    if (wait !== null) throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: wait });
    return { role: this.env.WB_DEPLOYMENT_ROLE };
  }
}
