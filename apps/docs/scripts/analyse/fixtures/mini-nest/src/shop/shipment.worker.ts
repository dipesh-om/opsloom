import { Injectable } from '@nestjs/common';
import { QueueConsumer } from '../queue.ts';

@Injectable()
@QueueConsumer('shipping', { kinds: ['ship', 'ship_retry'] })
export class ShipmentWorker {
  async handle(_msg: unknown) {}
}
