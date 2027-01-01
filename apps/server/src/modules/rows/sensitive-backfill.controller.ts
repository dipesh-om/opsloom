import { Body, Controller, HttpCode, Param, Post, Get } from '@nestjs/common';
import { SensitiveBackfillRequestSchema, SensitiveBackfillStatusSchema, type SensitiveBackfillRequest, type SensitiveBackfillStatus } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { type ScrubResult, SensitiveBackfillService } from './sensitive-backfill.service';

const StartedSchema = z.object({ runId: z.string() });
const ScrubbedSchema = z.object({ runId: z.string(), scrubbed: z.object({ history: z.number(), events: z.number(), jobs: z.number(), outbox: z.number(), deadLetters: z.number() }), done: z.boolean() });

/**
 * SP-CB-01 slice 6: start and read a `sensitive.backfill` run. No `@RequirePermission` on purpose: the service refuses everyone but a person
 * on a session first (an API key, the system, a workflow and break-glass readers get 403 without a permission lookup), then requires
 * `manage_tables`. Fail closed. The body names columns by key; it never carries a value.
 */
@Controller('v1')
export class SensitiveBackfillController {
  constructor(private readonly backfill: SensitiveBackfillService) {}

  @Post('tables/:id/sensitive-backfill')
  @RateLimit('sensitive-backfill', { capacity: 30, refillPerMinute: 30 })
  @HttpCode(202)
  @Contract({ body: SensitiveBackfillRequestSchema, response: StartedSchema, status: 202 })
  @TenantFrom('table', 'id')
  start(@Param('id') tableId: string, @Body(new ZodValidationPipe(SensitiveBackfillRequestSchema)) body: SensitiveBackfillRequest): Promise<{ runId: string }> {
    return this.backfill.start(tenantContext(), tableId, body);
  }

  @Get('tables/:id/sensitive-backfill/:runId')
  @Contract({ response: SensitiveBackfillStatusSchema })
  @TenantFrom('table', 'id')
  status(@Param('id') tableId: string, @Param('runId', new ZodValidationPipe(z.guid())) runId: string): Promise<SensitiveBackfillStatus> {
    return this.backfill.status(tenantContext(), tableId, runId);
  }

  @Post('tables/:id/sensitive-backfill/:runId/scrub')
  @HttpCode(200)
  @RateLimit('sensitive-backfill-scrub', { capacity: 10, refillPerMinute: 10 })
  @Contract({ response: ScrubbedSchema, status: 200 })
  @TenantFrom('table', 'id')
  scrub(@Param('id') tableId: string, @Param('runId', new ZodValidationPipe(z.guid())) runId: string): Promise<ScrubResult> {
    return this.backfill.scrub(tenantContext(), tableId, runId);
  }
}
