import { Module, type OnModuleInit } from '@nestjs/common';
import { RunReadAccessBinding } from '../integrations/run-access.port';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AvailableTransitionsBinding, RunSummaryBinding } from '../rows/ports';
import { RowsModule } from '../rows/rows.module';
import { AdoptionModule } from './adoption/adoption.module';
import { AutomationModule } from './automation/automation.module';
import { EngineCoreModule } from './engine-core.module';
import { EngineService } from './engine.service';
import { AvailableTransitionsImpl } from './pipeline/available-transitions';
import { PipelineModule } from './pipeline/pipeline.module';
import { EngineRunReadAccess } from './pipeline/run-read-access';
import { RunSummaryService } from './pipeline/run-summary.service';
import { TimersModule } from './timers/timers.module';

/**
 * The engine façade (Track D, Task 18b; 02 §3 "Module split"). The engine is four modules, each importing the one before it:
 * `EngineCoreModule` (definitions, the job ledger, ledger endpoints) <- `PipelineModule` (transition pipeline, runs and starts,
 * My tasks / Recent runs) <- `AutomationModule` (outbox, invokers, webhook, handlers, row-event listeners) and `TimersModule`.
 * This module imports all four and exports only `EngineService` (`startRun`, `fire`); other tracks import nothing below it.
 *
 * It binds the engine's ports into the modules that own the tokens: A's `RUN_SUMMARY` and `AVAILABLE_TRANSITIONS`
 * (`RunSummaryBinding`, `AvailableTransitionsBinding`) and O's `RUN_READ_ACCESS` (`RunReadAccessBinding`), each exactly once, in
 * `onModuleInit`; `ROW_CREATE_HOOK` is bound by `RowCreateHookImpl` (`PipelineModule`) through A's `RowCreateHookBinding`, also
 * in `onModuleInit`. A test that overrides a token still wins.
 */
@Module({
  imports: [EngineCoreModule, PipelineModule, AutomationModule, TimersModule, AdoptionModule, RowsModule, IntegrationsModule],
  providers: [EngineService],
  exports: [EngineService],
})
export class EngineModule implements OnModuleInit {
  constructor(
    private readonly runSummaryBinding: RunSummaryBinding,
    private readonly transitionsBinding: AvailableTransitionsBinding,
    private readonly runReadBinding: RunReadAccessBinding,
    private readonly runSummary: RunSummaryService,
    private readonly transitions: AvailableTransitionsImpl,
    private readonly runRead: EngineRunReadAccess,
  ) {}

  onModuleInit(): void {
    this.runSummaryBinding.bind(this.runSummary);
    this.transitionsBinding.bind(this.transitions.provide);
    this.runReadBinding.bind(this.runRead);
  }
}
