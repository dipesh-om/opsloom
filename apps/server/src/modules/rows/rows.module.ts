import { Module } from '@nestjs/common';
import { SecretsModule } from '../../common/secrets/secrets.module';
import { StorageModule } from '../../common/storage/storage.module';
import { AccessModule } from '../access/access.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { TablesModule } from '../tables/tables.module';
import { AVAILABLE_TRANSITIONS, AvailableTransitionsBinding, CalcStepBinding, ROW_CREATE_HOOK, RowCreateHookBinding, RUN_SUMMARY, RunSummaryBinding } from './ports';
import { RelatedRowsService } from './related-rows.service';
import { RowDetailService } from './row-detail.service';
import { RowEvents } from './row-events';
import { QueryController } from './query/query.controller';
import { QueryService } from './query/query.service';
import { FileAttachService } from './file-attach.service';
import { RowsController } from './rows.controller';
import { RowWriter } from './row-writer';
import { RowsService } from './rows.service';
import { PermissionService } from '../workspace/permission.service';
import { UnmaskController } from './unmask.controller';
import { UnmaskService } from './unmask.service';
import { NullRunSummary } from './run-summary';
import { SensitiveBackfillConsumer } from './sensitive-backfill.consumer';
import { SensitiveBackfillController } from './sensitive-backfill.controller';
import { BACKFILL_IO, PgBackfillIo, SensitiveBackfillService } from './sensitive-backfill.service';

/**
 * 02 §3 RowsModule (A writes; B reads). Task 11: `RowWriter` plus a minimal controller; Task 12 the access hook
 * points; Task 13 the full endpoint surface (`RowsController`), table events (`RowEvents`), row detail
 * (`RowDetailService`, `RowsService`) and the engine seams A stands in for until D's `EngineModule` and N's
 * `RealtimeModule` merge: `ROW_CREATE_HOOK` (no-op), `RUN_SUMMARY` (`NullRunSummary`), `AVAILABLE_TRANSITIONS`
 * (no-op). Realtime is N's global `RealtimeService`, idempotency N's `IdempotencyModule` (`@Idempotent` + `bind`).
 *
 * Track B's read side lives here too (`QueryController`, `QueryService`; `query/`).
 *
 * `ROW_ACCESS` is K's `AccessService` (AccessModule, C9/A-1); `TableCatalog` and `JOBS_PORT` come from `TablesModule`.
 */
@Module({
  imports: [TablesModule, AccessModule, StorageModule, IdempotencyModule, SecretsModule],
  controllers: [RowsController, QueryController, UnmaskController, SensitiveBackfillController],
  providers: [
    RowWriter,
    QueryService, // B's reads (list, facets, group counts, export, global search); ROW_ACCESS comes from AccessModule
    RowsService,
    FileAttachService, // CE-M5b: copy a file another cell holds
    PermissionService, // CE-A3 A3.3b: the unmask service checks `unmask_data` in its own transaction
    UnmaskService,
    { provide: BACKFILL_IO, useClass: PgBackfillIo }, // SP-CB-01 slice 6: `sensitive.backfill`
    SensitiveBackfillService,
    SensitiveBackfillConsumer,
    RowDetailService,
    RelatedRowsService,
    RowEvents,
    NullRunSummary,
    // (Task 18b) D binds the real `RUN_SUMMARY` and `AVAILABLE_TRANSITIONS` through these (A's defaults until then)
    { provide: RunSummaryBinding, useFactory: (n: NullRunSummary) => new RunSummaryBinding(n), inject: [NullRunSummary] },
    { provide: RUN_SUMMARY, useExisting: RunSummaryBinding },
    // (Task 12b) D binds the real hook through `RowCreateHookBinding` (no-op until then), exactly once
    RowCreateHookBinding,
    { provide: ROW_CREATE_HOOK, useFactory: (b: RowCreateHookBinding) => b.hook, inject: [RowCreateHookBinding] },
    CalcStepBinding, // (Track R Task 47) RulesModule binds the calc step
    AvailableTransitionsBinding,
    { provide: AVAILABLE_TRANSITIONS, useFactory: (b: AvailableTransitionsBinding) => b.provider, inject: [AvailableTransitionsBinding] },
  ],
  exports: [RowWriter, RowEvents, RowsService, QueryService, RowDetailService, RUN_SUMMARY, ROW_CREATE_HOOK, RowCreateHookBinding, RunSummaryBinding, AvailableTransitionsBinding, AVAILABLE_TRANSITIONS, CalcStepBinding],
})
export class RowsModule {}
