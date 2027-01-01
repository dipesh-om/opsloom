import { Injectable } from '@nestjs/common';

@Injectable()
export class JobsService {
  enqueue(_tx: unknown, _msg: unknown): Promise<void> {
    return Promise.resolve();
  }
}
