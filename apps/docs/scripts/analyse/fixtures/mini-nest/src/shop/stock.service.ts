import { Injectable } from '@nestjs/common';

@Injectable()
export class StockService {
  constructor(private readonly db: any) {}

  async reserve(body: unknown) {
    await this.db.updateTable('stock').set(body).execute();
    return this.db.withSchema('warehouse').selectFrom('bins').selectAll().execute();
  }

  // built-in method names must never be mistaken for query-builder calls
  describe(buf: Buffer, n: number) {
    return `${buf.toString('hex')}:${buf.toString('utf8')}:${n.toString()}:${String(n).valueOf()}:${n.hasOwnProperty('x')}`;
  }
}
