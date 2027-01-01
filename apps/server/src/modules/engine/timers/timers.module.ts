import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../../integrations/integrations.module';
import { WorkspaceModule } from '../../workspace/workspace.module';
import { PipelineModule } from '../pipeline/pipeline.module';
import { runMoveHookProvider } from '../pipeline/run-move';
import { TimerHandler } from './timer.handler';
import { TimersCancelHook, TimersScheduleHook, TimersService } from './timers.service';

/**
 * `TimersModule` (Task 18b): state timers: `TimersService`, business hours, the `timer` job handler (the SQL side of
 * `enqueue_due_timers` is migration 0003/0007). Imports `PipelineModule`. The cancel (10) and schedule (30) hooks join `applyMove`
 * through `RUN_MOVE_HOOKS`, so the pipeline never imports this module.
 */
@Module({
  imports: [PipelineModule, WorkspaceModule, IntegrationsModule],
  providers: [
    TimersService,
    TimersCancelHook,
    TimersScheduleHook,
    runMoveHookProvider(TimersCancelHook),
    runMoveHookProvider(TimersScheduleHook),
    TimerHandler,
  ],
  exports: [TimersService],
})
export class TimersModule {}
