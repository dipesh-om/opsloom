import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { TablesModule } from '../tables/tables.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { ReportCompiler } from './compiler/report-compiler';
import { ReportBuildConsumer } from './build.consumer';
import { ReportRefreshConsumer } from './refresh.consumer';
import { ReportRequeueConsumer } from './requeue.consumer';
import { ReportAccessService } from './report-access';
import { ReportBuilder } from './report-builder';
import { ReportDiff } from './report-diff';
import { ReportReader } from './report-reader';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/**
 * Reports (Track AN, spec 2026-10-03-analytics-reporting-design.md §9): CRUD and definition resolution (Task 19). The
 * compiler (Task 20), the pool and the build (Tasks 22-23) plug in as their own providers.
 */
@Module({
  imports: [WorkspaceModule, TablesModule, AccessModule],
  controllers: [ReportsController],
  providers: [ReportsService, ReportAccessService, ReportReader, ReportDiff, ReportBuilder, ReportBuildConsumer, ReportRefreshConsumer, ReportRequeueConsumer, ReportCompiler],
  exports: [ReportsService, ReportBuilder, ReportCompiler],
})
export class ReportsModule {}
