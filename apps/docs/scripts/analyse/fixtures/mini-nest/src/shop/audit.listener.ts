import { Injectable } from '@nestjs/common';
import { EventBus } from '../event-bus.ts';

@Injectable()
export class AuditListener {
  constructor(private readonly bus: EventBus) {}

  onModuleInit(): void {
    this.bus.subscribe('order.placed', () => {});
  }
}
