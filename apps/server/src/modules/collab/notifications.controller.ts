import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type LedgerQuery,
  LedgerQuerySchema,
  type MarkReadRequest,
  MarkReadRequestSchema,
  type NotificationDTO,
  NotificationDTOSchema,
  type Page,
  PageSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { NotificationsService } from './notifications.service';

/** 02-interfaces.md §3 CollabModule: the caller's own notification inbox (member, own rows only). */
@Controller('v1')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  /** GET /v1/workspaces/:ws/notifications: `LedgerQuery` → `Page<NotificationDTO>`, newest first. */
  @Get('workspaces/:ws/notifications')
  @Contract({ query: LedgerQuerySchema, response: PageSchema(NotificationDTOSchema) })
  @TenantWorkspace()
  list(@Query(new ZodValidationPipe(LedgerQuerySchema)) q: LedgerQuery): Promise<Page<NotificationDTO>> {
    return this.notifications.list(tenantContext(), q);
  }

  /** POST /v1/notifications/read: `{ids}` (own only, foreign ignored) or `{all: true}` across the caller's workspaces. */
  @Post('notifications/read')
  @HttpCode(204)
  @Contract({ body: MarkReadRequestSchema, response: null, status: 204 })
  async read(@Body(new ZodValidationPipe(MarkReadRequestSchema)) body: MarkReadRequest): Promise<void> {
    await this.notifications.markRead(requireUserActor(), body);
  }

  /** DELETE /v1/notifications/:id: own; another user's → 404. */
  @Delete('notifications/:id')
  @HttpCode(204)
  @Contract({ response: null, status: 204 })
  @TenantFrom('notification', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    await this.notifications.remove(tenantContext(), id);
  }
}
