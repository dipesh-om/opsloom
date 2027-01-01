import { Injectable } from '@nestjs/common';

@Injectable()
export class EventBus {
  subscribe(_name: string, _fn: () => void): void {}
  dispatch(_name: string): void {}
}
