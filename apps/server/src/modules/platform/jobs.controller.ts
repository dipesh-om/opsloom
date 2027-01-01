import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type DeadLetterActionRequest,
  DeadLetterActionRequestSchema,
  type OutboxBacklogDTO,
  OutboxBacklogDTOSchema,
  type OutboxBacklogQuery,
  OutboxBacklogQuerySchema,
  type Page,
  PageSchema,
  type PlatformDeadLetterDTO,
  PlatformDeadLetterDTOSchema,
  type PlatformJobDTO,
  PlatformJobDTOSchema,
  type PlatformJobsQuery,
  PlatformJobsQuerySchema,
  QueueNameEnum,
  type QueueName,
  type QueueStatsDTO,
  QueueStatsDTOSchema,
  type QueueWorkspaceDepthDTO,
  QueueWorkspaceDepthDTOSchema,
  type RetryJobsRequest,
  RetryJobsRequestSchema,
  type RetryJobsResultDTO,
  RetryJobsResultDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { PlatformDlqService } from './dlq.service';
import { PlatformJobsService } from './jobs.service';
import { platformContext } from './platform-context';
import { PlatformAuditDenied, PlatformRoute } from './platform-route.decorator';

const DlqQueue = new ZodValidationPipe(z.enum(['wb_dlq', 'inflow_dlq']));
// the five work queues: dead-letter queues have no depth samples (their depth is `dlqDepth` on the stats)
const WorkQueue = new ZodValidationPipe(QueueNameEnum.exclude(['wb_dlq', 'inflow_dlq']));
const MsgId = new ZodValidationPipe(z.string().uuid());
const DlqQuerySchema = z.object({ workspace: z.string().optional(), before: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });
type DlqQuery = z.infer<typeof DlqQuerySchema>;
const DepthsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() });
type DepthsQuery = z.infer<typeof DepthsQuerySchema>;

/** Queues, jobs and dead letters across workspaces (02 §12.4, D5): metadata only; retry, replay and discard need `manage_platform_jobs`. */
@Controller('v1/platform')
export class PlatformJobsController {
  constructor(
    private readonly jobs: PlatformJobsService,
    private readonly dlq: PlatformDlqService,
  ) {}

  /** GET /v1/platform/queues: `view_platform` → QueueStatsDTO[]. */
  @Get('queues')
  @Contract({ response: z.array(QueueStatsDTOSchema) })
  @PlatformRoute('view_platform', { action: 'queues.list' })
  queues(): Promise<QueueStatsDTO[]> {
    return this.dlq.stats(platformContext());
  }

  /** GET /v1/platform/queues/:queue/workspaces: top workspaces by sampled depth. */
  @Get('queues/:queue/workspaces')
  @Contract({ query: DepthsQuerySchema, response: z.array(QueueWorkspaceDepthDTOSchema) })
  @PlatformRoute('view_platform', { action: 'queues.workspaces' })
  workspaces(
    @Param('queue', WorkQueue) queue: QueueName,
    @Query(new ZodValidationPipe(DepthsQuerySchema)) q: DepthsQuery,
  ): Promise<QueueWorkspaceDepthDTO[]> {
    return this.dlq.workspaceDepths(platformContext(), queue, q.limit ?? 20);
  }

  /** GET /v1/platform/outbox: `view_platform` → the outbox backlog per workspace and queue (`queue`, `limit`), counts and ages only. */
  @Get('outbox')
  @Contract({ query: OutboxBacklogQuerySchema, response: z.array(OutboxBacklogDTOSchema) })
  @PlatformRoute('view_platform', { action: 'outbox.list' })
  outbox(@Query(new ZodValidationPipe(OutboxBacklogQuerySchema)) q: OutboxBacklogQuery): Promise<OutboxBacklogDTO[]> {
    return this.jobs.outbox(platformContext(), q);
  }

  /** GET /v1/platform/jobs: `view_platform` → Page<PlatformJobDTO>. */
  @Get('jobs')
  @Contract({ query: PlatformJobsQuerySchema, response: PageSchema(PlatformJobDTOSchema) })
  @PlatformRoute('view_platform', { action: 'jobs.list' })
  list(@Query(new ZodValidationPipe(PlatformJobsQuerySchema)) q: PlatformJobsQuery): Promise<Page<PlatformJobDTO>> {
    return this.jobs.list(platformContext(), q);
  }

  /** POST /v1/platform/jobs/retry → `{retried, skipped}`. */
  @Post('jobs/retry')
  @HttpCode(200)
  @Contract({ body: RetryJobsRequestSchema, response: RetryJobsResultDTOSchema })
  @PlatformRoute('manage_platform_jobs', { action: 'jobs.retry' })
  @PlatformAuditDenied('jobs.retry')
  retry(@Body(new ZodValidationPipe(RetryJobsRequestSchema)) body: RetryJobsRequest): Promise<RetryJobsResultDTO> {
    return this.jobs.retry(platformContext(), body);
  }

  /** GET /v1/platform/dlq/:queue: `view_platform` → Page<PlatformDeadLetterDTO>. */
  @Get('dlq/:queue')
  @Contract({ query: DlqQuerySchema, response: PageSchema(PlatformDeadLetterDTOSchema) })
  @PlatformRoute('view_platform', { action: 'dlq.list' })
  deadLetters(
    @Param('queue', DlqQueue) queue: 'wb_dlq' | 'inflow_dlq',
    @Query(new ZodValidationPipe(DlqQuerySchema)) q: DlqQuery,
  ): Promise<Page<PlatformDeadLetterDTO>> {
    return this.dlq.list(platformContext(), queue, q);
  }

  /** POST /v1/platform/dlq/:queue/:msgId/replay → 204; `not_found`, `job_not_retryable` (workspace not active). */
  @Post('dlq/:queue/:msgId/replay')
  @HttpCode(204)
  @Contract({ body: DeadLetterActionRequestSchema, response: null, status: 204 })
  @PlatformRoute('manage_platform_jobs', { action: 'dlq.replay' })
  @PlatformAuditDenied('dlq.replay')
  async replay(
    @Param('queue', DlqQueue) queue: 'wb_dlq' | 'inflow_dlq',
    @Param('msgId', MsgId) msgId: string,
    @Body(new ZodValidationPipe(DeadLetterActionRequestSchema)) body: DeadLetterActionRequest,
  ): Promise<void> {
    await this.dlq.replay(platformContext(), queue, msgId, body);
  }

  /** POST /v1/platform/dlq/:queue/:msgId/discard → 204; `not_found`. */
  @Post('dlq/:queue/:msgId/discard')
  @HttpCode(204)
  @Contract({ body: DeadLetterActionRequestSchema, response: null, status: 204 })
  @PlatformRoute('manage_platform_jobs', { action: 'dlq.discard' })
  @PlatformAuditDenied('dlq.discard')
  async discard(
    @Param('queue', DlqQueue) queue: 'wb_dlq' | 'inflow_dlq',
    @Param('msgId', MsgId) msgId: string,
    @Body(new ZodValidationPipe(DeadLetterActionRequestSchema)) body: DeadLetterActionRequest,
  ): Promise<void> {
    await this.dlq.discard(platformContext(), queue, msgId, body);
  }
}
