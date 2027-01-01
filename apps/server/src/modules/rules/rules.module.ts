import { Module, type OnModuleInit } from '@nestjs/common';
import { FunctionsModule } from '../functions/functions.module';
import { AccessModule } from '../access/access.module';
import { RowsModule } from '../rows/rows.module';
import { TablesModule } from '../tables/tables.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { CalcStepBinding } from '../rows/ports';
import { CalcStep } from '../tables/calc/calc-step';
import { CalcCallerChecks } from '../tables/calc/calc-caller-checks';
import { RuleCallerChecks } from './caller-checks';
import { LiveCalcSource } from '../tables/calc/calc-source';
import { CalcRecomputeConsumer } from './calc-recompute.consumer';
import { CALC_SOURCE } from './calc-source.port';
import { RulesCompareConsumer } from './compare.consumer';
import { DEFAULT_RULE_REPORT_LIMITS, RULE_REPORT_LIMITS, type RuleReportLimits } from './report-limits';
import { RuleCompareService } from './rule-compare.service';
import { RuleExplainService } from './rule-explain.service';
import { RuleImpactService } from './rule-impact.service';
import { RulesReportsController } from './rules-reports.controller';
import { RulesController } from './rules.controller';
import { RuleRecomputeService } from './rule-recompute.service';
import { RuleResolver } from './rule-resolver';
import { RuleRunner } from './rule-runner';
import { RulesService } from './rules.service';
import { RuleUsages } from './usages';

/**
 * Rules (Track R, spec 2026-09-30-rules-engine-design.md §9): definitions, drafts, versions, evaluation (the resolver and
 * the runner, which sends code rules to the Functions worker pool), usages, and publishing with its checks. Other modules
 * that consume rules import this one: `RuleUsages` records their use, `RuleCallerChecks` is where they register how a new
 * version is checked against their use.
 */
@Module({
  imports: [WorkspaceModule, FunctionsModule, TablesModule, RowsModule, AccessModule],
  // the reports controller first: `workspaces/:ws/rules/compare` must not be read as a rule id
  controllers: [RulesReportsController, RulesController],
  providers: [
    RulesService,
    RuleResolver,
    RuleRunner,
    RuleUsages,
    RuleCallerChecks,
    CalcCallerChecks,
    CalcStep,
    RuleImpactService,
    RuleExplainService,
    RuleCompareService,
    RuleRecomputeService,
    RulesCompareConsumer,
    CalcRecomputeConsumer,
    // the live provider over `data_columns.calc` / `data_tables.checks` (Task 50); tests swap in the stand-in
    LiveCalcSource,
    { provide: CALC_SOURCE, useExisting: LiveCalcSource },
    { provide: RULE_REPORT_LIMITS, useFactory: (): RuleReportLimits => ({ ...DEFAULT_RULE_REPORT_LIMITS }) },
  ],
  exports: [RulesService, RuleResolver, RuleRunner, RuleUsages, RuleCallerChecks, CALC_SOURCE],
})
export class RulesModule implements OnModuleInit {
  constructor(
    private readonly binding: CalcStepBinding,
    private readonly step: CalcStep,
  ) {}

  /** RowWriter's calculated-column step (Track R Task 47); RowsModule cannot import this module, so it is bound here, once. */
  onModuleInit(): void {
    if (!this.binding.isBound()) this.binding.bind(this.step);
  }
}
