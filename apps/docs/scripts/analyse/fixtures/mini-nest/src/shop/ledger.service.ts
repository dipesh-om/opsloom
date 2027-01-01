import { Injectable } from '@nestjs/common';

@Injectable()
export class LedgerService {
  constructor(private readonly db: any) {}

  async post(body: unknown) {
    await this.insert(body);
    await this.audit();
  }

  async settle(body: unknown) {
    await this.#postEntry(body);
    await this.#again();
  }

  #postEntry = async (body: unknown) => {
    await this.#insertEntry(body);
  };

  async #insertEntry(body: unknown) {
    await this.db.insertInto('ledger_entries').values(body).execute();
  }

  async #again() {
    await this.settle({});
  }

  private async insert(body: unknown) {
    await this.db.insertInto('ledger_entries').values(body).execute();
  }

  private async audit() {
    await this.post({});
  }
}
