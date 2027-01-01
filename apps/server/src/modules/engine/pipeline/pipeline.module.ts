import { Module } from '@nestjs/common';
import { AccessModule } from '../../access/access.module';
import { CollabModule } from '../../collab/collab.module';
import { NotificationsService } from '../../collab/notifications.service';
import { FormsModule } from '../../forms/forms.module';
import { FunctionsModule } from '../../functions/functions.module';
import { IdempotencyModule } from '../../idempotency/idempotency.module';
import { IntegrationsModule } from '../../integrations/integrations.module';
import { LedgerModule } from '../../ledger/ledger.module';
import { RulesModule } from '../../rules/rules.module';
import { RowsModule } from '../../rows/rows.module';
import { TablesModule } from '../../tables/tables.module';
import { WorkspaceModule } from '../../workspace/workspace.module';
// Deviation (lint zone allow-list): `notification.port` is a leaf (token and port) that the pipeline,
// the notify handler and the timer handler all use; it is provided here and exported to the modules that import this one.
import { NOTIFICATIONS } from '../automation/notification.port';
import { EngineCoreModule } from '../engine-core.module';
import { AvailableTransitionsImpl } from './available-transitions';
import { FireTransitionHandler } from './fire-transition.handler';
import { PipelineService } from './pipeline.service';
import { SqlPreCallLedger } from './pre-call.port';
import { SampleRunController } from './sample-run.controller';
import { SampleRunService } from './sample-run.service';
import { SampleCaptureController } from './sample-capture.controller';
import { SampleCaptureService } from './sample-capture.service';
import { RowCreateHookImpl } from './row-create.hook';
import { RunAccess } from './run-access';
import { RunMove, RunMoveHookRegistry, RUN_MOVE_HOOKS } from './run-move';
import { EngineRunReadAccess } from './run-read-access';
import { RunSequence } from './run-sequence';
import { RunSummaryService } from './run-summary.service';
import { RunsController } from './runs.controller';
import { RunSlaService } from './run-sla.service';
import { RunsService } from './runs.service';
import { StartRunService } from './start-run.service';
import { TasksController } from './tasks.controller';
import { AvailableBatch } from './available-batch';
import { TasksService } from './tasks.service';

/**
 * `PipelineModule` (Task 18b): the transition pipeline (stages, effects, `runAutomatic`, start checks, the `fire_transition`
 * handler), runs and starts (`StartRunService`, `RunMove.applyMove`, `RunAccess`, `RunSequence`), the `ROW_CREATE_HOOK`
 * implementation (it binds itself in `onModuleInit`), My tasks / Recent runs, and the engine's implementations of A's
 * `RUN_SUMMARY` / `AVAILABLE_TRANSITIONS` and O's `RUN_READ_ACCESS` (`EngineModule` binds them). It imports `EngineCoreModule` only
 * (never `AutomationModule` or `TimersModule`): their `applyMove` work arrives through `RUN_MOVE_HOOKS`.
 */
@Module({
  imports: [EngineCoreModule, CollabModule, TablesModule, AccessModule, FunctionsModule, WorkspaceModule, RowsModule, IdempotencyModule, FormsModule, IntegrationsModule, RulesModule, LedgerModule],
  controllers: [RunsController, TasksController, SampleCaptureController, SampleRunController],
  providers: [
    // runs. `RUN_MOVE_HOOKS` is the registry's array: `AutomationModule` (outbox, 20) and `TimersModule` (timers 10 and 30) add their hooks.
    RunMoveHookRegistry,
    { provide: RUN_MOVE_HOOKS, useFactory: (r: RunMoveHookRegistry) => r.hooks, inject: [RunMoveHookRegistry] },
    RunSequence,
    RunMove,
    RunAccess,
    RunsService,
    RunSlaService,
    StartRunService,
    SampleCaptureService,
    SampleRunService,
    AvailableBatch,
    TasksService,
    RowCreateHookImpl,
    PipelineService,
    FireTransitionHandler,
    SqlPreCallLedger,
    { provide: NOTIFICATIONS, useExisting: NotificationsService },
    // the ports `EngineModule` binds into A's and O's modules
    RunSummaryService,
    AvailableTransitionsImpl,
    EngineRunReadAccess,
  ],
  exports: [
    EngineCoreModule,
    PipelineService,
    StartRunService,
    RunsService,
    RunMove,
    RunAccess,
    RunSequence,
    RunMoveHookRegistry,
    RUN_MOVE_HOOKS,
    NOTIFICATIONS,
    RunSummaryService,
    AvailableTransitionsImpl,
    EngineRunReadAccess,
    RowCreateHookImpl,
    SampleRunService,
  ],
})
export class PipelineModule {}
