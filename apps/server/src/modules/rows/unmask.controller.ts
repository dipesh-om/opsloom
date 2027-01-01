import { Body, Controller, HttpCode, Param, Post, Res } from '@nestjs/common';
import { UnmaskRequestSchema, UnmaskResponseSchema, type UnmaskRequest, type UnmaskResponse } from '@wb/types';
import type { Response } from 'express';
import { Contract } from '../../common/contract';
import { PlatformError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { UnmaskService } from './unmask.service';

/**
 * CE-A3 A3.3b: `POST /v1/tables/:id/rows/:rowId/columns/:key/unmask`. No `@RequirePermission` and no `@AuditDenied` on purpose:
 * the service checks `unmask_data` itself, after the view and masked-level checks, so a caller who cannot see the cell learns
 * nothing from a 403, and it writes its own `data.unmask_denied` rows (rate limited). Not `@Idempotent`: a replay store would keep the value.
 */
@Controller('v1')
export class UnmaskController {
  constructor(private readonly unmask: UnmaskService) {}

  @Post('tables/:id/rows/:rowId/columns/:key/unmask')
  @HttpCode(200)
  @Contract({ response: UnmaskResponseSchema })
  @TenantFrom('table', 'id')
  async reveal(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Param('key') key: string,
    @Body(new ZodValidationPipe(UnmaskRequestSchema)) body: UnmaskRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UnmaskResponse> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    try {
      return await this.unmask.unmask(tenantContext(), tableId, rowId, key, body.reason);
    } catch (e) {
      const wait = e instanceof PlatformError && e.code === 'rate_limited' ? (e.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds : undefined;
      if (wait !== undefined) res.setHeader('Retry-After', String(wait));
      throw e;
    }
  }
}
