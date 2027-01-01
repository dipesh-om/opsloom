import { Controller, Get, Post } from '@nestjs/common';
import { type ChannelStatus, ChannelStatusListSchema, type NotificationDelivery, NotificationDeliverySchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { RateLimit } from '../../../common/rate-limit';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { NotificationChannelsService } from './channels.service';

/** SP1-06b channel status and the test send to yourself. `manage_integrations` in the service. */
@Controller('v1')
export class NotificationChannelsController {
  constructor(private readonly channels: NotificationChannelsService) {}

  /** GET /v1/workspaces/:ws/notification-channels: email, sms, whatsapp: configured or not, and by which adapter (no host or credential) */
  @Contract({ response: ChannelStatusListSchema })
  @Get('workspaces/:ws/notification-channels')
  @TenantWorkspace()
  status(): Promise<ChannelStatus[]> {
    return this.channels.status(tenantContext());
  }

  /** POST /v1/workspaces/:ws/notification-channels/email/test: queues a test message to the caller's own verified address (5 per hour per caller, 20 per hour per workspace); answers the delivery */
  @Contract({ response: NotificationDeliverySchema })
  @Post('workspaces/:ws/notification-channels/email/test')
  @TenantWorkspace()
  @RateLimit('channel-test', { capacity: 5, refillPerMinute: 5 / 60, perCaller: true })
  testEmail(): Promise<NotificationDelivery> {
    return this.channels.testSend(tenantContext());
  }
}
