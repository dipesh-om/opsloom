import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { FunctionsModule } from '../functions/functions.module';
import { RulesModule } from '../rules/rules.module';
import { TablesModule } from '../tables/tables.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { BindingsController } from './bindings.controller';
import { BindingsService } from './bindings.service';
import { GraphRepo } from './graph.repo';
import { EngineJobRunner } from './jobs/engine-job-runner';
import { EngineJobsModule } from './jobs/engine-jobs.module';
import { LedgerController } from './ledger.controller';
import { LedgerService } from './ledger.service';
import { ActivationGates } from './activation-gates';
import { PublishService } from './publish.service';
import { UnpublishService } from './unpublish.service';
import { ValidateService } from './validate.service';
import { WorkflowSamplesController } from './samples/samples.controller';
import { WorkflowSamplesService } from './samples/samples.service';
import { WorkflowTemplatesController } from './templates/templates.controller';
import { WorkflowTemplatesService } from './templates/templates.service';
import { WorkflowCallerChecks } from './workflow-caller-checks';
import { WorkflowsController } from './workflows.controller';
import { WorkflowsService } from './workflows.service';

/**
 * `EngineCoreModule` (internal; Task 18b): definitions (workflows, validate, publish, bindings), the job ledger and its runner,
 * and the event and job ledger endpoints. Imports nothing from `pipeline/`, `automation/`, `timers/` (lint zone), apart from the
 * pure validators `validate.ts` shares with the pipeline (`start-checks`, `effects/effects-validate`).
 *
 * Deviations from the plan's split (recorded in the commit): My tasks / Recent runs (`TasksService`, `TasksController`) and
 * `RunSummaryService` live in `PipelineModule`, because they need `PipelineService` / `RunAccess`, and the pipeline imports this
 * module (core cannot import it back).
 */
@Module({
  imports: [TablesModule, AccessModule, RulesModule, FunctionsModule, WorkspaceModule, EngineJobsModule],
  controllers: [WorkflowsController, BindingsController, LedgerController, WorkflowSamplesController, WorkflowTemplatesController],
  providers: [WorkflowsService, GraphRepo, ValidateService, ActivationGates, PublishService, UnpublishService, BindingsService, EngineJobRunner, LedgerService, WorkflowCallerChecks, WorkflowSamplesService, WorkflowTemplatesService],
  exports: [WorkflowSamplesService, WorkflowsService, GraphRepo, ValidateService, ActivationGates, PublishService, UnpublishService, BindingsService, LedgerService, EngineJobsModule],
})
export class EngineCoreModule {}
