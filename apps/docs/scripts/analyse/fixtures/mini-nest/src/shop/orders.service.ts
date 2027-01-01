import { Injectable } from '@nestjs/common';
import { StockService } from './stock.service.ts';
import { JobsService } from '../jobs.service.ts';

@Injectable()
export class OrdersService {
  constructor(
    private readonly stock: StockService,
    private readonly jobs: JobsService,
    private readonly db: any,
  ) {}

  findOne(id: string) {
    return this.db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirst();
  }

  async place(body: unknown) {
    await this.stock.reserve(body);
    await this.db.insertInto('orders').values(body).execute();
    await this.db.insertInto('order_outbox').values({ kind: 'placed' }).execute();
    await this.jobs.enqueue(this.db, { kind: 'ship' });
  }

  async cancel(id: string) {
    await this.db.deleteFrom('orders').where('id', '=', id).execute();
  }

  async archive(table: string) {
    return this.db.selectFrom(table).selectAll().execute();
  }
}
