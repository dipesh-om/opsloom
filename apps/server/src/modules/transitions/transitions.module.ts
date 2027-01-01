import { Module } from '@nestjs/common';
import { EngineModule } from '../engine/engine.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { RowsModule } from '../rows/rows.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { BulkTransitionsService } from './bulk-transitions.service';
import { TransitionsController } from './transitions.controller';

/**
 * TransitionsModule (02 §3, Track D Task 10): the HTTP routes (fire, available, and CE-O1's bulk fire) of the transition pipeline. The pipeline itself
 * (`PipelineService`, stages, `RunMove`) lives in the engine's `PipelineModule`; this module reaches it through the `EngineModule` façade (`EngineService`).
 */
@Module({
  imports: [EngineModule, IdempotencyModule, RowsModule, WorkspaceModule],
  controllers: [TransitionsController],
  providers: [BulkTransitionsService],
})
export class TransitionsModule {}
