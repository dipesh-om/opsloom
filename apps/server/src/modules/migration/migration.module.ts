import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EngineModule } from '../engine/engine.module';
import { LedgerModule } from '../ledger/ledger.module';
import { RowsModule } from '../rows/rows.module';
import { TablesModule } from '../tables/tables.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { MigrationBatchController, MigrationCurrentDeploymentController, MigrationReadController, MigrationWindowController } from './migration.controller';
import { OverdueController } from './overdue.controller';
import { OverdueService } from './overdue.service';
import { MemberWriter } from './member-writer';
import { MigrationService } from './migration.service';

/** CE-M1 import mode: the owner's window, the migration key's batches. See docs/architecture/design/ce-m1-m2-import-mode.md. */
@Module({ imports: [EngineModule, LedgerModule, AuthModule, WorkspaceModule, RowsModule, TablesModule], controllers: [MigrationWindowController, MigrationCurrentDeploymentController, MigrationReadController, MigrationBatchController, OverdueController], providers: [MigrationService, MemberWriter, OverdueService] })
export class MigrationModule {}
