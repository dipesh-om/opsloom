import { Body, Controller, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { type BulkTransitionRequest, BulkTransitionRequestSchema, type BulkTransitionResult, BulkTransitionResultSchema, AvailableTransitionDTOSchema, type AvailableTransitionDTO, type TransitionRequest, TransitionRequestSchema, type TransitionResult, TransitionResultSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { PlatformError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { isValidIdempotencyKey } from '../idempotency/request-hash';
import { Idempotent } from '../idempotency/idempotent.decorator';
import { EngineService } from '../engine/engine.service';
import { BulkTransitionsService } from './bulk-transitions.service';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';

/**
 * Transitions (02 §3, Track D Task 10). Both routes are the caller's own request: the pipeline fires as trigger `user`
 * (it refuses any other trigger for a user identity, and `system_only` transitions for a user), so nothing here can reach
 * an automatic, signal, timer or fallback fire. Rights are the pipeline's stage 1 (`transitionAccess`); the run's
 * workspace comes from the route (`TenantFrom('run')`).
 *
 * The fire is `@Idempotent('transitions')` (Task 12c, Rev 7 H6): the commit transaction binds the key and stores the `TransitionResult`.
 */
@Controller('v1')
export class TransitionsController {
  constructor(
    private readonly engine: EngineService,
    private readonly bulk: BulkTransitionsService,
  ) {}

  /** GET /v1/runs/:runId/available-transitions: run readable (404 otherwise) → what the caller may fire from the run's state */
  @Contract({ response: z.array(AvailableTransitionDTOSchema) })
  @Get('runs/:runId/available-transitions')
  @TenantFrom('run', 'runId')
  available(@Param('runId') runId: string): Promise<AvailableTransitionDTO[]> {
    return this.engine.available(tenantContext(), runId);
  }

  /**
   * POST /v1/runs/:runId/transitions/:key: stage 1 access → 200 TransitionResult (`committed: false` for `dryRun`);
   * 409 conflict / run_not_running / row_changed, 403 transition_role / transition_condition / not_assignee / four_eyes / row_scope,
   * 422 invalid_form / type_mismatch / checks_failed / warnings_unconfirmed / precheck_failed / function_* / idempotency_mismatch,
   * 409 idempotency_in_progress, 504 pipeline_timeout. `Idempotency-Key`: a repeat returns the stored result (a `dryRun` ignores the key).
   */
  @Contract({ body: TransitionRequestSchema, response: TransitionResultSchema })
  @Post('runs/:runId/transitions/:key')
  @HttpCode(200)
  @Idempotent('transitions')
  @TenantFrom('run', 'runId')
  fire(
    @Param('runId') runId: string,
    @Param('key') key: string,
    @Body(new ZodValidationPipe(TransitionRequestSchema)) body: TransitionRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<TransitionResult> {
    return this.engine.fire(tenantContext(), runId, key, body, { idempotencyKey: idempotencyKey ?? null });
  }

  /**
   * POST /v1/tables/:tableId/transitions/:key/bulk (CE-O1): fire `key` on the current run of `workflowId` of each row (≤ 500)
   * → 200 `{fired, failed}` (per-row results; the HTTP status is 200 whatever the mix). Each row is the single-run fire (stage 1
   * access, four-eyes, row scope, checks, `expectedVersions`), so a refused or failed row is reported and not fired and never
   * undoes another row. `Idempotency-Key` is REQUIRED (400 without): one key per run is derived from it, so a retry replays the
   * rows that committed and fires only the rest. Not `@Idempotent`: that interceptor stores ONE answer per request, the unit here is the row.
   */
  @Contract({ body: BulkTransitionRequestSchema, response: BulkTransitionResultSchema })
  @Post('tables/:tableId/transitions/:key/bulk')
  @HttpCode(200)
  @TenantFrom('table', 'tableId')
  fireBulk(
    @Param('tableId') tableId: string,
    @Param('key') key: string,
    @Body(new ZodValidationPipe(BulkTransitionRequestSchema)) body: BulkTransitionRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<BulkTransitionResult> {
    if (idempotencyKey === undefined || !isValidIdempotencyKey(idempotencyKey)) {
      throw new PlatformError('bad_request', 'A bulk transition needs an Idempotency-Key of 8–128 characters of A-Z, a-z, 0-9, "_", ".", ":" or "-"');
    }
    return this.bulk.fire(tenantContext(), tableId, key, body, idempotencyKey);
  }
}
