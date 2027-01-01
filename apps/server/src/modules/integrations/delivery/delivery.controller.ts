import { Controller, Get, Param, Query } from '@nestjs/common';
import { type DeliveryListQuery, DeliveryListQuerySchema, type DeliveryPage, DeliveryPageSchema, type NotificationDelivery, NotificationDeliverySchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { NotificationDeliveryService } from './delivery.service';

/** CE-I1 delivery status (read only; deliveries are queued by the platform's own flows, never by a client). `manage_integrations` in the service. */
@Controller('v1')
export class NotificationDeliveryController {
  constructor(private readonly deliveries: NotificationDeliveryService) {}

  /** GET /v1/workspaces/:ws/notification-deliveries?status&channel&limit&before: newest first, keyset */
  @Contract({ query: DeliveryListQuerySchema, response: DeliveryPageSchema })
  @Get('workspaces/:ws/notification-deliveries')
  @TenantWorkspace()
  list(@Query(new ZodValidationPipe(DeliveryListQuerySchema)) q: DeliveryListQuery): Promise<DeliveryPage> {
    return this.deliveries.list(tenantContext(), q);
  }

  /** GET /v1/workspaces/:ws/notification-deliveries/:id */
  @Contract({ response: NotificationDeliverySchema })
  @Get('workspaces/:ws/notification-deliveries/:id')
  @TenantWorkspace()
  get(@Param('id') id: string): Promise<NotificationDelivery> {
    return this.deliveries.get(tenantContext(), id);
  }
}
