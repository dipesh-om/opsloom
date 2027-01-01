import { Injectable } from '@nestjs/common';
import { registerEngineHandler, registerTrackEngineHandler, SystemSchedulers } from '../scheduler.ts';

@Injectable()
export class NightlyService {
  constructor(private readonly schedulers: SystemSchedulers, private readonly db: any) {
    this.schedulers.registerHandler('shop_nightly', async () => void (await this.tick()));
    registerEngineHandler('shop.notify', { handle: () => this.#notify() });
    registerTrackEngineHandler('shop.settle', this);
  }

  async tick() {
    await this.db.selectFrom('orders').selectAll().execute();
  }

  async #notify() {
    await this.db.insertInto('notifications').values({}).execute();
  }

  async prepare() {
    await this.db.updateTable('orders').set({}).execute();
  }
}
