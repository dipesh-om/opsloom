import type { DiscoveryService } from '@nestjs/core';
import type { Env } from '../../config/env';
import type { DbService } from '../../db/db.service';
import { fakeDb } from './bullmq-test-harness';
import { BullmqTransport } from './bullmq-transport';
import { DEFAULT_JOBS_CONFIG } from './jobs.config';
import { JobsRunner } from './jobs.runner';

describe('[platform] JobsRunner (delivery only; the BullmqRunner owns the polling)', () => {
  const make = (providers: unknown[] = []) =>
    new JobsRunner(
      {} as DbService,
      { ...DEFAULT_JOBS_CONFIG },
      { WORKER_MODE: 'all' } as Env,
      { getProviders: () => providers } as unknown as DiscoveryService,
      new BullmqTransport(),
    );

  test('bootstrap validates the consumers and starts nothing (no database access, no timers)', () => {
    const runner = make();
    expect(() => runner.onApplicationBootstrap()).not.toThrow();
    expect(runner.consumerQueues()).toEqual([]);
  });

  test('stop() resolves with nothing in flight', async () => {
    await expect(make().stop()).resolves.toBeUndefined();
  });

  test('an invalid body is dead-lettered in a worker transaction for the outbox row workspace (RLS rejects claims {})', async () => {
    const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
    const h = fakeDb();
    const runner = new JobsRunner(h.db, { ...DEFAULT_JOBS_CONFIG }, { WORKER_MODE: 'all' } as Env, { getProviders: () => [] } as unknown as DiscoveryService, new BullmqTransport());
    await runner.deliver('wb_jobs', { msgId: '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee', workspaceId: WS, claim: 0, deliveries: 1, message: 'garbage' });
    const claims = h.log.filter((x) => /set_config/i.test(x.sql)).flatMap((x) => x.params).join(' ');
    expect(claims).toContain(WS);
    expect(h.stmts().some((x) => x.sql.startsWith('insert into public.dead_letters') && x.params.includes(WS))).toBe(true);
    expect(h.stmts().some((x) => x.sql.startsWith('update public.queue_outbox set state = \'dead\'') && x.params.includes(WS))).toBe(true);
    expect(h.commits()).toBe(1);
  });
});
