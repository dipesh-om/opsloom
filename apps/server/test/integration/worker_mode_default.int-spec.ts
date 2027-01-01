import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { BullmqRunner } from '../../src/modules/jobs/bullmq-runner';
import { OutboxRelay } from '../../src/modules/jobs/outbox-relay';
import { SystemSchedulers } from '../../src/modules/jobs/system-schedulers';

// A spec that builds AppModule itself (replica_routing, auth_tenant, ...) must not start the queue relay, the BullMQ workers or the system
// schedulers: they share the one database and Redis of the run, so they claim the rows of another spec's drain and deadlock with its workspace drop.
describe('[testing] int specs run the app without background workers', () => {
  test('an AppModule built with no WORKER_MODE of its own has relay, workers and schedulers off', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    try {
      expect(moduleRef.get(OutboxRelay).enabled).toBe(false);
      expect(moduleRef.get(BullmqRunner).enabled).toBe(false);
      expect(moduleRef.get(SystemSchedulers).enabled).toBe(false);
    } finally {
      await moduleRef.close();
    }
  });
});
