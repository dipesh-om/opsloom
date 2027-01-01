import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { RowsModule } from '../rows/rows.module';
import { TablesModule } from '../tables/tables.module';
import { BindingResolver } from './binding-resolver';
import { BindingsController } from './bindings.controller';
import { FunctionsController } from './functions.controller';
import { FunctionsService } from './functions.service';
import { FunctionPool } from './pool';

/**
 * Functions (Track L): definitions, versions, the server worker pool and binding resolution (Task 7). Bindings read
 * through the real providers: `TableCatalog` (TablesModule), `RowsService`/`QueryService` (RowsModule) and the
 * `ROW_ACCESS` port (AccessModule).
 */
@Module({
  imports: [TablesModule, RowsModule, AccessModule],
  controllers: [FunctionsController, BindingsController],
  providers: [FunctionsService, { provide: FunctionPool, useFactory: () => new FunctionPool() }, BindingResolver],
  exports: [FunctionsService, FunctionPool, BindingResolver],
})
export class FunctionsModule {}
