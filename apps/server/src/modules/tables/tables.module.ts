import { forwardRef, Module } from '@nestjs/common';
import { COMMIT_LSN } from '../../common/db/commit-lsn.port';
import { PrimaryCommitLsn } from '../../common/db/commit-lsn.fallback';
import { JOBS_PORT } from '../../common/jobs/jobs.port';
import { LedgeredJobs } from '../../common/jobs/ledgered-jobs';
import { SecretsModule } from '../../common/secrets/secrets.module';
import { StorageModule } from '../../common/storage/storage.module';
import { AccessModule } from '../access/access.module';
import { ColumnsController } from './columns.controller';
import { CalcBackfillConsumer, CalcBackfillProducer } from './ddl/calc-backfill.consumer';
import { DdlExecutor } from './ddl/ddl-executor';
import { IndexBuilder } from './ddl/index-builder';
import { SwapGuard } from './ddl/swap-guard';
import { TypeBackfillConsumer, TypeChangeConfig } from './ddl/type-backfill.consumer';
import { ModulesController } from './modules.controller';
import { PurgeConsumer } from './purge.consumer';
import { ColumnRenameService } from './rename-column';
import { TableKeysController } from './table-keys.controller';
import { TableKeysService } from './table-keys.service';
import { TablesController } from './tables.controller';
import { TableCatalog } from './table-catalog';
import { TablesService } from './tables.service';

/** Track A: modules, tables and columns (02 §3 TablesModule). Controllers arrive in Tasks 4–9. */
@Module({
  // `ROW_ACCESS` is K's `AccessService` (AccessModule). Cycle TablesModule → AccessModule → WorkspaceModule → TablesModule
  // (WorkspacesService needs TablesService.createWorkspaceSchema), broken with forwardRef on each edge.
  imports: [StorageModule, SecretsModule, forwardRef(() => AccessModule)],
  controllers: [ModulesController, TablesController, ColumnsController, TableKeysController],
  providers: [
    TablesService,
    TableKeysService,
    ColumnRenameService,
    TableCatalog,
    DdlExecutor,
    PurgeConsumer,
    SwapGuard,
    IndexBuilder,
    TypeBackfillConsumer,
    TypeChangeConfig,
    // COMMIT_LSN keeps A's fallback (N records commit LSNs per request only); ReplicaRouter and JobsService come from the global DbModule/JobsModule.
    // Track R Task 46/49: the calc_backfill producer and its consumer
    CalcBackfillProducer,
    CalcBackfillConsumer,
    PrimaryCommitLsn,
    { provide: COMMIT_LSN, useExisting: PrimaryCommitLsn },
    // A's `wb_maintenance` messages get a `public.jobs` ledger row, then go through N's JobsService.enqueue
    LedgeredJobs,
    { provide: JOBS_PORT, useExisting: LedgeredJobs },
  ],
  exports: [TablesService, TableKeysService, TableCatalog, DdlExecutor, PurgeConsumer, SwapGuard, IndexBuilder, TypeBackfillConsumer, TypeChangeConfig, CalcBackfillConsumer, JOBS_PORT, COMMIT_LSN],
})
export class TablesModule {}
