import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { LedgerController } from './ledger.controller';
import { LedgerAdminService } from './ledger-admin.service';
import { LedgerBalanceVerifyConsumer } from './ledger-balance-verify.consumer';
import { LedgerBalanceVerifyService } from './ledger-balance-verify.service';
import { LedgerCutoverService } from './ledger-cutover.service';
import { LedgerHistoryService } from './ledger-history.service';
import { LedgerManualService } from './ledger-manual.service';
import { LedgerOpeningAdminService } from './ledger-opening-admin.service';
import { LedgerOpeningService } from './ledger-opening.service';
import { LedgerPoster } from './ledger-poster';
import { LedgerReadService } from './ledger-read.service';
import { LedgerWorkflowPost } from './ledger-workflow-post';

/** CE-L1: the ledger writer and the ledger API. Consumers (payments, the engine `ledger_post` effect) import this module for the poster. */
@Module({ imports: [AuthModule, WorkspaceModule, AccessModule], controllers: [LedgerController], providers: [LedgerPoster, LedgerReadService, LedgerAdminService, LedgerManualService, LedgerOpeningService, LedgerOpeningAdminService, LedgerCutoverService, LedgerHistoryService, LedgerWorkflowPost, LedgerBalanceVerifyService, LedgerBalanceVerifyConsumer], exports: [LedgerPoster, LedgerHistoryService, LedgerWorkflowPost, LedgerOpeningService, LedgerCutoverService] })
export class LedgerModule {}
