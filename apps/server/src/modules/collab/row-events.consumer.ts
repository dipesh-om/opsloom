import { Injectable, OnModuleInit } from '@nestjs/common';
import { isUuid, type RowEventPayload } from '@wb/types';
import { EventBus } from '../jobs/event-bus';
import { FollowersService } from './followers.service';

/**
 * Track P Task 3: `row.created` makes the acting user (ui / api / import) a follower with reason `author`. Subscribes
 * to N's EventBus under the stable name `collab.follows`; it is not a queue consumer of its own.
 */
@Injectable()
export class RowEventsConsumer implements OnModuleInit {
  constructor(
    private readonly bus: EventBus,
    private readonly followers: FollowersService,
  ) {}

  onModuleInit(): void {
    this.bus.subscribe(
      'row.created',
      async (msg, ctx) => {
        const p = msg.payload as RowEventPayload;
        if (!p.actorId || !isUuid(p.actorId) || !isUuid(p.rowId) || !isUuid(p.tableId)) return;
        if (p.origin !== 'ui' && p.origin !== 'api' && p.origin !== 'import') return;
        await this.followers.follow(ctx.tx, msg.workspaceId, p.tableId, p.rowId, p.actorId, 'author');
      },
      { subscriber: 'collab.follows' },
    );
  }
}
