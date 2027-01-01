import { Controller, Get, Param, Query } from '@nestjs/common';
import { type ActivityItem, ActivityItemSchema, type ActivityQuery, ActivityQuerySchema, type Page, PageSchema } from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { ActivityService } from './activity.service';

/** 02-interfaces.md §3 CollabModule: the unified row activity feed. */
@Controller('v1')
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  /** GET /v1/tables/:id/rows/:rowId/activity: `t:view` → Page<ActivityItem>, newest first, 100 per page */
  @Get('tables/:id/rows/:rowId/activity')
  @Contract({ query: ActivityQuerySchema, response: PageSchema(ActivityItemSchema) })
  @TenantFrom('table', 'id')
  list(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Query(new ZodValidationPipe(ActivityQuerySchema)) q: ActivityQuery,
  ): Promise<Page<ActivityItem>> {
    requireUserActor();
    return this.activity.list(tenantContext(), tableId, rowId.toLowerCase(), q);
  }
}
