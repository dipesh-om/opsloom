import { Controller, Delete, HttpCode, Param, Put } from '@nestjs/common';
import { Contract } from '../../common/contract';
import { DbService } from '../../db/db.service';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { FollowersService } from './followers.service';
import { RowContext } from './row-context';

/** 02-interfaces.md §3 CollabModule: follow / unfollow a row (`t:view`, 204, idempotent). */
@Controller('v1')
export class FollowersController {
  constructor(
    private readonly db: DbService,
    private readonly rowContext: RowContext,
    private readonly followers: FollowersService,
  ) {}

  @Put('tables/:id/rows/:rowId/follow')
  @HttpCode(204)
  @Contract({ response: null, status: 204 })
  @TenantFrom('table', 'id')
  async follow(@Param('id') tableId: string, @Param('rowId') rowId: string): Promise<void> {
    const ctx = tenantContext();
    const userId = requireUserActor().userId!;
    await this.db.withTenant(ctx, async (tx) => {
      await this.rowContext.load(tx, ctx, tableId, rowId.toLowerCase(), 'view');
      await this.followers.follow(tx, ctx.workspaceId, tableId, rowId.toLowerCase(), userId, 'manual');
    });
  }

  @Delete('tables/:id/rows/:rowId/follow')
  @HttpCode(204)
  @Contract({ response: null, status: 204 })
  @TenantFrom('table', 'id')
  async unfollow(@Param('id') tableId: string, @Param('rowId') rowId: string): Promise<void> {
    const ctx = tenantContext();
    const userId = requireUserActor().userId!;
    await this.db.withTenant(ctx, async (tx) => {
      await this.rowContext.load(tx, ctx, tableId, rowId.toLowerCase(), 'view');
      await this.followers.unfollow(tx, ctx.workspaceId, tableId, rowId.toLowerCase(), userId);
    });
  }
}
