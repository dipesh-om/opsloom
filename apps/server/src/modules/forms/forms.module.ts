import { Module } from '@nestjs/common';
import { StorageModule } from '../../common/storage/storage.module';
import { AccessModule } from '../access/access.module';
import { FunctionsModule } from '../functions/functions.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { RulesModule } from '../rules/rules.module';
import { RowsModule } from '../rows/rows.module';
import { TablesModule } from '../tables/tables.module';
import { FormCallerChecks } from './form-rules';
import { FormsController } from './forms.controller';
import { FormsRepo } from './forms.repo';
import { FormsService } from './forms.service';

/**
 * Forms (Track O): the library, versions and drafts (Task 7), publish checks (Task 8), `validateSubmission` and the
 * run-local unique lock (Task 9); the rows form path (`submitRowForm`, Task 11; needs `RowWriter`, so `RowsModule` is imported, and `RowsController` reaches `FormsService` through `ModuleRef` because Rows -> Forms -> Functions -> Rows would be a cycle). `RulesModule` (Track R Task 57) gives the rules a form calls, their usages and the caller check (`FormCallerChecks`); `FunctionsModule` runs computed Functions; `AccessModule` provides `ROW_ACCESS`. `DbModule` is global.
 */
@Module({
  imports: [StorageModule, TablesModule, AccessModule, FunctionsModule, RowsModule, RulesModule, IntegrationsModule],
  controllers: [FormsController],
  providers: [FormsService, FormsRepo, FormCallerChecks],
  exports: [FormsService],
})
export class FormsModule {}
