import { Module } from '@nestjs/common';
import { AccessModule } from '../../access/access.module';
import { TablesModule } from '../tables.module';
import { UserStateController } from './user-state.controller';
import { UserStateService } from './user-state.service';
import { ViewsController } from './views.controller';
import { ViewsService } from './views.service';

/**
 * Saved views (Track B). `ROW_ACCESS` is K's `AccessService`, bound once in `AccessModule` (imported here).
 */
@Module({
  imports: [TablesModule, AccessModule],
  controllers: [ViewsController, UserStateController],
  providers: [ViewsService, UserStateService],
  exports: [ViewsService],
})
export class ViewsModule {}
