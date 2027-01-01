import { forwardRef, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { TablesModule } from '../tables/tables.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { StorageModule } from '../../common/storage/storage.module';
import { ActivityController } from './activity.controller';
import { ActivityService } from './activity.service';
import { AssigneesController } from './assignees.controller';
import { AssigneesService } from './assignees.service';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { CollabActivity } from './collab-activity';
import { CommentsController } from './comments.controller';
import { CommentsService } from './comments.service';
import { FollowersController } from './followers.controller';
import { FollowersService } from './followers.service';
import { CollabPurge } from './purge.handler';
import { RowEventsConsumer } from './row-events.consumer';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { RowContext } from './row-context';

/**
 * CollabModule (Track P; 02-interfaces.md §3). Task 2: `RowContext` (row guard), `NotificationsService` and the inbox
 * endpoints. Task 3: followers, `CollabActivity`, the `row.created` author-follow subscriber. Task 4: comments and notes. Task 5: attachments. Task 6: assignees. Task 7: the activity feed. Task 8: `CollabPurge` (row/table purge clean-up). DbModule, RealtimeModule and JobsModule are global.
 */
@Module({
  imports: [StorageModule, forwardRef(() => AccessModule), forwardRef(() => TablesModule), forwardRef(() => WorkspaceModule)],
  controllers: [NotificationsController, FollowersController, CommentsController, AttachmentsController, AssigneesController, ActivityController],
  providers: [RowContext, NotificationsService, FollowersService, CollabActivity, RowEventsConsumer, CollabPurge, CommentsService, AttachmentsService, AssigneesService, ActivityService],
  exports: [RowContext, NotificationsService, FollowersService, CollabActivity, AssigneesService],
})
export class CollabModule {}
