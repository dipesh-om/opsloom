import { Module } from '@nestjs/common';
import { EventBus } from './event-bus.ts';
import { JobsService } from './jobs.service.ts';

@Module({ providers: [EventBus, JobsService] })
export class JobsModule {
  static forRoot() {
    return JobsModule;
  }
}
