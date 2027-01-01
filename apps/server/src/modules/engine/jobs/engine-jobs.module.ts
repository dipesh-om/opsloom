import { Module } from '@nestjs/common';
import { EngineJobsService } from './engine-jobs.service';

/**
 * The producer side of the engine's job ledger on its own, so another module (Track A's `JOBS_PORT`:
 * `imports: [EngineJobsModule]` + `{ provide: JOBS_PORT, useExisting: EngineJobsService }`) can use it without
 * importing `EngineModule` (a TablesModule <-> EngineModule cycle). No imports: `JobsModule` (`JobsService`,
 * `JOBS_CONFIG`) and `DbModule` are global.
 */
@Module({ providers: [EngineJobsService], exports: [EngineJobsService] })
export class EngineJobsModule {}
