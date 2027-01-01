import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { redisConnectionOptions } from '../../common/redis/redis.config';
import { ENV, type Env } from '../../config/env';
import { BullmqRunner } from './bullmq-runner';
import { BullmqTransport } from './bullmq-transport';
import { EventBus, WbEventsConsumer } from './event-bus';
import { JOBS_CONFIG, jobsConfigFromEnv } from './jobs.config';
import { OutboxRelay } from './outbox-relay';
import { JobsRunner } from './jobs.runner';
import { JobsService } from './jobs.service';

import { SystemSchedulers } from './system-schedulers';

/**
 * The job framework (Track N Tasks 4–6). Task 4: `JobsService.enqueue` (transactional outbox) and `JOBS_CONFIG`.
 * Task 5: `JobsRunner` (discovers `@QueueConsumer` providers; pollers only when `WORKER_MODE` is `all|worker`),
 * `EventBus` and the single `wb_events` consumer. Fairness is the relay's cap per (workspace, queue). Task 13d: three-phase handlers; `MAX_JOB_AGE` → `JOBS_CONFIG.maxJobAgeSeconds`. Global so producers and subscribers (A, D, E, P) need not import it. DbModule is global.
 */
@Global()
@Module({
  imports: [DiscoveryModule],
  providers: [JobsService, JobsRunner, OutboxRelay, BullmqRunner, SystemSchedulers, EventBus, WbEventsConsumer, { provide: JOBS_CONFIG, inject: [ENV], useFactory: (env: Env) => jobsConfigFromEnv(env) },
    // BullmqTransport is the only transport; REDIS_URL is required, else startup fails
    {
      provide: BullmqTransport,
      inject: [ENV],
      useFactory: (env: Env) => {
        const redis = redisConnectionOptions(env);
        if (!redis) throw new Error('REDIS_URL is required: BullMQ is the only queue transport');
        return new BullmqTransport(redis);
      },
    }],
  exports: [JobsService, JobsRunner, EventBus, JOBS_CONFIG, BullmqTransport, SystemSchedulers],
})
export class JobsModule {}
