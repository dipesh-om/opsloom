import { Controller, Headers, HttpCode, Param, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { isUuid } from '@wb/types';
import type { Request } from 'express';
import { Contract } from '../../../common/contract';
import { Public } from '../../../common/decorators';
import { PlatformError } from '../../../common/errors';
import { getRequestContext } from '../../../common/request-context';
import { PaymentsWebhookLimiter } from './webhook.limiter';
import { PaymentWebhookService } from './webhook.service';

const WebhookAckSchema = z.object({ ok: z.literal(true) });

/**
 * Track H Task 7 (02 §13.4): `POST /v1/integrations/webhooks/:connectorId`, public. `setup.ts` parses this path as raw bytes
 * (no JSON parser, 1 MB cap), so the signature is checked over exactly what was sent. The workspace is resolved from the
 * connector id alone; the body never decides it.
 * 200 `{ok:true}` for every verified delivery (applied, duplicate, stale, unmatched, terminal_mismatch, underpaid, recorded);
 * `401 invalid_signature` (one message for every failed check), `404 not_found` (unknown or malformed connector id),
 * `413 payload_too_large`, `429 rate_limited` + Retry-After.
 */
@Controller('v1/integrations')
export class PaymentWebhookController {
  constructor(
    private readonly webhooks: PaymentWebhookService,
    private readonly limiter: PaymentsWebhookLimiter,
  ) {}

  @Post('webhooks/:connectorId')
  @Contract({ response: WebhookAckSchema, status: 200 })
  @HttpCode(200)
  @Public()
  async receive(@Param('connectorId') connectorId: string, @Req() req: Request, @Headers() headers: Record<string, string | string[] | undefined>): Promise<{ ok: true }> {
    // a malformed id costs nothing: no bucket token, no database access
    if (!isUuid(connectorId)) throw new PlatformError('not_found', 'Not found');
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const wait = this.limiter.flood(ip);
    if (wait !== null) {
      throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: wait });
    }
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    await this.webhooks.receive({ connectorId: connectorId.toLowerCase(), rawBody, headers, ip, requestId: getRequestContext().requestId });
    return { ok: true };
  }
}
