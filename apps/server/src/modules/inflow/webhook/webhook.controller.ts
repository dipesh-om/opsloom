import { Controller, Headers, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import { type InflowWebhookResult, InflowWebhookResultSchema } from '@wb/types';
import type { Request, Response } from 'express';
import { Contract } from '../../../common/contract';
import { PlatformError } from '../../../common/errors';
import { getRequestContext } from '../../../common/request-context';
import { Public } from '../../../common/decorators';
import { headerOf } from './webhook-auth';
import { InflowWebhookIpLimiter } from './ip-limiter';
import { InflowWebhookService } from './webhook.service';

/**
 * 02 §3 InflowModule, Task 13: `POST /v1/inflow/webhooks/:syncId`, public. `setup.ts` parses this path as raw bytes (no
 * JSON parser), so the signature is checked over exactly what was sent, before any parsing. The secret travels only in
 * `x-wb-signature` (HMAC) or `x-wb-secret` (redacted from request logs); never in the URL.
 * 202 `{inserted, updated, unchanged, failed}`; a replay is 202 with zeros and `Idempotent-Replay: true`.
 * Errors: `404 not_found` (unknown, malformed, other-tenant, disabled or non-webhook sync), `401 invalid_signature`,
 * `400 bad_request` (malformed Idempotency-Key, corrupt Content-Encoding body), `413 payload_too_large` (over 1 MB or 250
 * records), `422 type_mismatch`, `409 sync_running` (a run of the sync is already active: the run insert hit its unique
 * index), `429 rate_limited` + Retry-After (per-IP limit, per-sync rate, failed-credential rate, or the sync is busy with
 * another call: retryable), `503 queue_backpressure` + Retry-After (this process is at its webhook concurrency limit, or
 * the job queue is full).
 */
@Controller('v1/inflow')
export class WebhookController {
  constructor(
    private readonly webhooks: InflowWebhookService,
    private readonly ips: InflowWebhookIpLimiter,
  ) {}

  @Post('webhooks/:syncId')
  @Contract({ response: InflowWebhookResultSchema, status: 202 })
  @HttpCode(202)
  @Public()
  async receive(
    @Param('syncId') syncId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-wb-signature') signature: string | undefined,
    @Headers('x-wb-secret') secret: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<InflowWebhookResult> {
    // a malformed id costs nothing: no limiter token, no database access
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(syncId)) throw new PlatformError('not_found', 'Not found');
    // in-process per-IP (/64 for IPv6) and global limit, before any database access
    const wait = this.ips.take(req.ip ?? req.socket.remoteAddress ?? 'unknown');
    if (wait !== null) {
      throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: wait });
    }
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const out = await this.webhooks.receive({
      syncId,
      rawBody,
      signature: headerOf(signature),
      header: (name) => headerOf(req.headers[name]),
      secret: headerOf(secret),
      idempotencyKey: headerOf(idempotencyKey),
      requestId: getRequestContext().requestId,
    });
    if (out.replay) res.setHeader('Idempotent-Replay', 'true');
    if (out.keyIgnored) res.setHeader('Idempotency-Key-Ignored', 'true');
    return out.result;
  }
}
