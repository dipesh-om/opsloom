import { Body, Controller, Headers, HttpCode, Injectable, Logger, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import bcrypt from 'bcryptjs';
import { isUuid, type TypeSchema, validate } from '@wb/types';
import { sql } from 'kysely';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { Public } from '../../../common/decorators';
import { notFound, PlatformError } from '../../../common/errors';
import { randomUUID } from 'node:crypto';
import { getRequestContext, tryGetRequestContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { setCausedBy } from '../../../db/trace-binding';
import { linkStep, traceIdOf } from '../../../db/trace-links';
import { RateLimitService } from '../../ratelimit/ratelimit.service';
import { EngineJobsService } from '../jobs/engine-jobs.service';
import { isObject } from '../../../common/is-object';


/**
 * A fixed bcrypt hash (cost 10) compared against when the invoker has no secret or the header is missing, so a
 * delivery takes about as long whether or not the invoker exists with a secret.
 */
const DUMMY_HASH = bcrypt.hashSync('wb-invoker-dummy-secret', 10);
/** bcrypt reads at most 72 bytes; anything longer than a real secret (48 hex characters) cannot match. */
const MAX_SECRET_LENGTH = 200;
const MAX_IDEMPOTENCY_KEY = 200;
/** Deliveries per workspace: a burst of 300, refilled at 300 a minute. */
const WEBHOOK_LIMIT = { capacity: 300, refillPerMinute: 300 };
/** FAILED secret checks per invoker: a burst of 40, refilled at 40 a minute. A good delivery gives its token back. */
const WEBHOOK_AUTH_LIMIT = { capacity: 40, refillPerMinute: 40 };

interface InvokerLookup {
  workspace_id: string;
  kind: string;
  enabled: boolean;
  secret_hash: string | null;
  config: unknown;
}

/**
 * The public webhook delivery (Task 14). The workspace is only known through `private.webhook_invoker`; everything else
 * (the events row and the `invoke` job) is written in `withWorker(workspaceId)`, in one transaction.
 */
@Injectable()
export class WebhookService {
  readonly #logger = new Logger(WebhookService.name);

  constructor(
    private readonly db: DbService,
    private readonly jobs: EngineJobsService,
    private readonly limits: RateLimitService,
  ) {}

  async deliver(invokerId: string, secretHeader: string | undefined, idempotencyKey: string | undefined, body: unknown): Promise<{ eventId: string }> {
    const requestId = getRequestContext().requestId;
    if (!isUuid(invokerId)) throw notFound();
    const info = await this.db.withQueue(requestId, async (tx) => (await sql<InvokerLookup>`select * from private.webhook_invoker(${invokerId}::uuid)`.execute(tx)).rows[0]);
    if (!info || info.kind !== 'webhook' || !info.enabled) throw notFound();
    const ws = info.workspace_id;

    // pre-auth throttle: bcrypt is CPU-bound, so unauthenticated attempts are limited per invoker before the compare, and
    // never touch the workspace's delivery bucket. The token is taken up front (atomic under concurrency) but only a FAILED
    // compare keeps it: a right secret refunds it, so legitimate senders are capped by the workspace limit alone.
    const attempt = await this.limits.take(ws, `route:webhook-auth:${invokerId}`, WEBHOOK_AUTH_LIMIT);
    if (!attempt.allowed) throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: attempt.retryAfterSeconds });

    const candidate = typeof secretHeader === 'string' && secretHeader.length > 0 && secretHeader.length <= MAX_SECRET_LENGTH ? secretHeader : '';
    const matches = await bcrypt.compare(candidate, info.secret_hash ?? DUMMY_HASH);
    if (!matches || info.secret_hash === null || candidate === '') throw new PlatformError('invalid_secret', 'Missing or invalid x-invoker-secret');
    // Net effect: only FAILED attempts count against `route:webhook-auth:<invoker>`. The refund is best effort: if it fails the
    // sender merely keeps one token spent (it refills in a minute); an authenticated delivery must never turn into a 500.
    try {
      await this.limits.refund(ws, `route:webhook-auth:${invokerId}`, WEBHOOK_AUTH_LIMIT);
    } catch (e) {
      this.#logger.warn(`webhook auth bucket refund failed for invoker ${invokerId}: ${e instanceof Error ? e.message : String(e)}`);
    }

    const rate = await this.limits.take(ws, `route:webhook`, WEBHOOK_LIMIT);
    if (!rate.allowed) throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: rate.retryAfterSeconds });

    const payload = body === undefined ? {} : body;
    if (!isObject(payload)) throw new PlatformError('type_mismatch', 'The webhook body must be a JSON object', { boundary: `invoker:${invokerId}`, issues: [{ path: '', message: 'expected an object' }] });
    const schema = isObject(info.config) ? (info.config.inputSchema as TypeSchema | undefined) : undefined;
    if (isObject(schema) && Object.keys(schema).length > 0) {
      const res = validate(schema, payload);
      if (!res.ok) throw new PlatformError('type_mismatch', res.issues[0]?.message ?? 'The body does not match the invoker input schema', { boundary: `invoker:${invokerId}`, issues: res.issues });
    }

    const idem = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (idem.length > MAX_IDEMPOTENCY_KEY) throw new PlatformError('validation_failed', `Idempotency-Key is longer than ${MAX_IDEMPOTENCY_KEY} characters`);

    // a webhook call is an action of its own: one trace (the request's, minted for the POST)
    const trace = tryGetRequestContext()?.trace ?? { traceId: randomUUID(), causedBy: null };
    return this.db.withWorker(ws, requestId, async (tx) => {
      // the lookup above ran in its own transaction: re-check in the write transaction (share lock, so a delete in flight finishes first)
      // that the workspace is still not being deleted (SP-CB-07)
      const live = (await sql<{ status: string }>`select status from public.workspaces where id = ${ws}::uuid for share`.execute(tx)).rows[0];
      if (!live || live.status === 'deleting') throw notFound();
      let key: string | null = null;
      if (idem !== '') {
        key = `wh:${invokerId}:${idem}`;
        // concurrent deliveries of one key queue up here; the second one sees the first one's committed job
        await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
        const prior = (await sql<{ event_id: string | null }>`select event_id from public.jobs where workspace_id = ${ws}::uuid and idempotency_key = ${key}`.execute(tx)).rows[0];
        if (prior) {
          if (prior.event_id === null) throw new PlatformError('internal', 'webhook job without an event');
          return { eventId: prior.event_id };
        }
      }
      const ev = await sql<{ id: string }>`
        insert into public.events (workspace_id, source, type, depth, origin, payload, trace_id)
        values (${ws}::uuid, 'webhook', 'webhook', 0, ${JSON.stringify({ invokerId })}::jsonb, ${JSON.stringify(payload)}::jsonb, ${traceIdOf(tx)}::uuid)
        returning id`.execute(tx);
      const eventId = ev.rows[0].id;
      await linkStep(tx, ws, { kind: 'event', id: eventId }, 'webhook');
      setCausedBy(tx, { kind: 'event', id: eventId });
      await this.jobs.queue(tx, {
        workspaceId: ws,
        kind: 'invoke',
        idempotencyKey: key ?? `${eventId}:${invokerId}`,
        payload: { invokerId, payload, eventId },
        eventId,
        rootRunId: null,
        depth: 0,
      });
      return { eventId };
    }, { trace });
  }
}

/** POST /v1/invokers/:id/webhook: public (`x-invoker-secret`, optional `Idempotency-Key`). */
@Controller('v1')
export class WebhookController {
  constructor(private readonly webhook: WebhookService) {}

  /** 202 `{eventId}`; 404 not_found, 401 invalid_secret, 422 type_mismatch, 429 rate_limited. A repeated `Idempotency-Key` returns the first delivery's `eventId`. */
  @Contract({ response: z.object({ eventId: z.string() }), status: 202 })
  @Post('invokers/:id/webhook')
  @HttpCode(202)
  @Public()
  async deliver(
    @Param('id') id: string,
    @Headers('x-invoker-secret') secret: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ eventId: string }> {
    try {
      return await this.webhook.deliver(id, secret, idempotencyKey, body);
    } catch (err) {
      const after = err instanceof PlatformError && err.code === 'rate_limited' ? (err.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds : undefined;
      if (typeof after === 'number') res.setHeader('Retry-After', String(after));
      throw err;
    }
  }
}
