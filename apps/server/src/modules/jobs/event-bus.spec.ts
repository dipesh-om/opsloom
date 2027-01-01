import type { QueueMessage } from '@wb/types';
import { BullmqTransport } from './bullmq-transport';
import type { Transaction } from 'kysely';
import { afterCommit, closeAfterCommit, openAfterCommit } from '../../db/after-commit';
import type { DB } from '../../db/schema.generated';
import type { JobContext } from './consumer.decorator';
import { DeadJobError } from './dead-job.error';
import { type DeliveryRow, type DeliveryStore, EventBus, WbEventsConsumer } from './event-bus';
import { DEFAULT_JOBS_CONFIG } from './jobs.config';
import { QUEUE_OF_KIND } from './queues';
import { RetryLaterError } from './retry-later.error';

// Track N Task 5 (C1/N-5): N's in-process EventBus; the single wb_events consumer only dispatches.
// Task 13f (Rev 7 H10, key Rev 7b F9): per-listener savepoints and the event_deliveries ledger.

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';

const msgOf = (kind: string, key = `${kind}:k`): QueueMessage => ({
  workspaceId: WS,
  kind,
  jobId: '00000000-0000-0000-0000-000000000000',
  idempotencyKey: key,
  depth: 0,
  rootRunId: null,
  payload: {},
});

type Ctx = JobContext & { keepMessage: jest.Mock };
const fakeCtx = (): Ctx => {
  const tx = {} as Transaction<DB>;
  openAfterCommit(tx, 'job:wb_events:1');
  return ctxOn(tx);
};
const ctxOn = (tx: Transaction<DB>): Ctx => ({
  tx,
  msgId: '1',
  attempt: 1,
  queue: 'wb_events',
  requestId: 'job:wb_events:1',
  keepMessage: jest.fn(),
  afterCommit: (fn) => void afterCommit(tx, fn),
});

/** In-memory `event_deliveries` + savepoint log (the SQL store is covered by event_bus.int-spec.ts). */
class MemoryStore implements DeliveryStore {
  rows = new Map<string, DeliveryRow & { lastError: string | null }>();
  log: string[] = [];
  dlq: unknown[] = [];
  #id = (ws: string, key: string, sub: string) => `${ws}|${key}|${sub}`;
  row(key: string, sub: string) {
    return this.rows.get(this.#id(WS, key, sub));
  }
  async load(_tx: Transaction<DB>, ws: string, key: string, subscribers: string[]) {
    const out = new Map<string, DeliveryRow>();
    for (const sub of subscribers) {
      const id = this.#id(ws, key, sub);
      if (!this.rows.has(id)) this.rows.set(id, { status: 'pending', attempts: 0, lastError: null });
      const r = this.rows.get(id)!;
      out.set(sub, { status: r.status, attempts: r.attempts });
    }
    return out;
  }
  async savepoint() {
    this.log.push('savepoint');
  }
  async release() {
    this.log.push('release');
  }
  async rollback() {
    this.log.push('rollback');
  }
  async record(_tx: Transaction<DB>, ws: string, key: string, sub: string, row: DeliveryRow, lastError: string | null) {
    this.rows.set(this.#id(ws, key, sub), { ...row, lastError });
  }
  async deadLetter(_tx: Transaction<DB>, dlq: string, dead: unknown) {
    this.dlq.push({ dlq, dead });
  }
}

const busWith = (maxAttempts = 3) => {
  const store = new MemoryStore();
  return { store, bus: new EventBus(new BullmqTransport(), { ...DEFAULT_JOBS_CONFIG, maxAttempts }, store) };
};

describe('[platform] EventBus', () => {
  test('dispatch runs every subscriber for the kind, in registration order, sequentially', async () => {
    const order: string[] = [];
    const { bus } = busWith();
    bus.subscribe(
      'row.created',
      async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push('d');
      },
      { subscriber: 'd' },
    );
    bus.subscribe('row.created', async () => void order.push('p'), { subscriber: 'p' });
    bus.subscribe('row.updated', async () => void order.push('other kind'), { subscriber: 'd' });
    await expect(bus.dispatch(msgOf('row.created'), fakeCtx())).resolves.toEqual({ failed: [], dead: [] });
    expect(order).toEqual(['d', 'p']);
  });

  test('a throwing listener does not stop the next one', async () => {
    const calls: string[] = [];
    const { bus, store } = busWith();
    bus.subscribe(
      'row.created',
      async () => {
        calls.push('a');
        throw new Error('boom');
      },
      { subscriber: 'a' },
    );
    bus.subscribe('row.created', async () => void calls.push('b'), { subscriber: 'b' });
    const ctx = fakeCtx();
    expect(await bus.dispatch(msgOf('row.created'), ctx)).toEqual({ failed: ['a'], dead: [] });
    expect(calls).toEqual(['a', 'b']);
    // each listener in its own savepoint: a's rolled back, b's released
    expect(store.log).toEqual(['savepoint', 'rollback', 'savepoint', 'release']);
    expect(store.row('row.created:k', 'a')).toEqual({ status: 'failed', attempts: 1, lastError: 'boom' });
    expect(store.row('row.created:k', 'b')).toMatchObject({ status: 'done', attempts: 0 });
    // the message is kept for a's retry
    expect(ctx.keepMessage).toHaveBeenCalledTimes(1);
  });

  test('only listeners not yet done run; done and dead ones are skipped (ledger by idempotencyKey)', async () => {
    const calls: string[] = [];
    const { bus, store } = busWith();
    let failA = true;
    bus.subscribe(
      'row.created',
      async () => {
        calls.push('a');
        if (failA) throw new Error('boom');
      },
      { subscriber: 'a' },
    );
    bus.subscribe('row.created', async () => void calls.push('b'), { subscriber: 'b' });
    await bus.dispatch(msgOf('row.created'), fakeCtx());
    failA = false;
    const ctx = fakeCtx();
    // a re-sent copy: another msgId, the same idempotencyKey
    expect(await bus.dispatch(msgOf('row.created'), { ...ctx, msgId: '2' })).toEqual({ failed: [], dead: [] });
    expect(calls).toEqual(['a', 'b', 'a']);
    expect(ctx.keepMessage).not.toHaveBeenCalled();
    expect(store.row('row.created:k', 'a')).toMatchObject({ status: 'done', attempts: 1 });
    // a third delivery runs nobody
    await bus.dispatch(msgOf('row.created'), fakeCtx());
    expect(calls).toEqual(['a', 'b', 'a']);
  });

  test('a listener that keeps failing is dead-lettered alone at maxAttempts', async () => {
    const { bus, store } = busWith(2);
    bus.subscribe(
      'row.created',
      async () => {
        throw new Error('always');
      },
      { subscriber: 'a' },
    );
    let b = 0;
    bus.subscribe('row.created', async () => void b++, { subscriber: 'b' });
    expect(await bus.dispatch(msgOf('row.created'), fakeCtx())).toEqual({ failed: ['a'], dead: [] });
    const ctx = fakeCtx();
    expect(await bus.dispatch(msgOf('row.created'), { ...ctx, attempt: 2 })).toEqual({ failed: [], dead: ['a'] });
    expect(ctx.keepMessage).not.toHaveBeenCalled(); // nobody left to retry: the message is deleted
    expect(b).toBe(1);
    expect(store.row('row.created:k', 'a')).toEqual({ status: 'dead', attempts: 2, lastError: 'always' });
    expect(store.dlq).toEqual([
      {
        dlq: 'wb_dlq',
        dead: expect.objectContaining({
          queue: 'wb_events',
          subscriber: 'a',
          error: 'always',
          attempts: 2,
          reason: 'max_attempts',
          message: expect.objectContaining({ idempotencyKey: 'row.created:k' }),
        }),
      },
    ]);
  });

  test('a DeadJobError dead-letters that listener at once', async () => {
    const { bus, store } = busWith(5);
    bus.subscribe(
      'row.created',
      async () => {
        throw new DeadJobError('nope');
      },
      { subscriber: 'a' },
    );
    expect(await bus.dispatch(msgOf('row.created'), fakeCtx())).toEqual({ failed: [], dead: ['a'] });
    expect(store.row('row.created:k', 'a')).toMatchObject({ status: 'dead', attempts: 1 });
    expect(store.dlq).toEqual([{ dlq: 'wb_dlq', dead: expect.objectContaining({ subscriber: 'a', reason: 'dead_job' }) }]);
  });

  test('a listener paused with countsAsAttempt false stays pending and keeps its attempts', async () => {
    const { bus, store } = busWith();
    bus.subscribe(
      'row.created',
      async () => {
        throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
      },
      { subscriber: 'a' },
    );
    const ctx = fakeCtx();
    expect(await bus.dispatch(msgOf('row.created'), ctx)).toEqual({ failed: [], dead: [] });
    expect(store.row('row.created:k', 'a')).toMatchObject({ status: 'pending', attempts: 0 });
    expect(store.log).toEqual(['savepoint', 'rollback']);
    expect(ctx.keepMessage).toHaveBeenCalledWith(30);
  });

  test('the kept delay honours a RetryLaterError delay of a failed listener', async () => {
    const { bus } = busWith();
    bus.subscribe(
      'row.created',
      async () => {
        throw new RetryLaterError(600, 'upstream');
      },
      { subscriber: 'a' },
    );
    const ctx = fakeCtx();
    expect(await bus.dispatch(msgOf('row.created'), ctx)).toEqual({ failed: ['a'], dead: [] });
    expect(ctx.keepMessage).toHaveBeenCalledWith(600); // max(backoffSeconds(1) ≤ 10, 600)
  });

  test('last_error is capped at 2000 characters', async () => {
    const { bus, store } = busWith();
    bus.subscribe(
      'row.created',
      async () => {
        throw new Error('x'.repeat(5000));
      },
      { subscriber: 'a' },
    );
    await bus.dispatch(msgOf('row.created'), fakeCtx());
    expect(store.row('row.created:k', 'a')?.lastError).toHaveLength(2000);
  });

  test('duplicate subscriber names fail', () => {
    const { bus } = busWith();
    bus.subscribe('row.created', async () => undefined, { subscriber: 'a' });
    bus.subscribe('row.updated', async () => undefined, { subscriber: 'a' }); // another kind: fine
    expect(() => bus.subscribe('row.created', async () => undefined, { subscriber: 'a' })).toThrow('duplicate_subscriber: row.created/a');
  });

  test('a listener without a subscriber name gets <kind>#<registration index>', async () => {
    const { bus, store } = busWith();
    bus.subscribe('row.created', async () => undefined);
    bus.subscribe('row.created', async () => undefined, { subscriber: 'named' });
    bus.subscribe('row.created', async () => undefined);
    await bus.dispatch(msgOf('row.created'), fakeCtx());
    expect([...store.rows.keys()].map((k) => k.split('|')[2])).toEqual(['row.created#0', 'named', 'row.created#2']);
  });

  test('dispatch of a kind nobody subscribed to is a no-op', async () => {
    const { bus, store } = busWith();
    await expect(bus.dispatch(msgOf('row.archived'), fakeCtx())).resolves.toEqual({ failed: [], dead: [] });
    expect(store.rows.size).toBe(0);
  });

  test('listeners receive the message and the job context', async () => {
    const { bus } = busWith();
    const seen: unknown[] = [];
    bus.subscribe('purge_rows', async (m, c) => void seen.push([m.kind, c.msgId]), { subscriber: 'collab.purge' });
    await bus.dispatch(msgOf('purge_rows'), fakeCtx());
    expect(seen).toEqual([['purge_rows', '1']]);
  });

  test('a failed listener on another queue is dead-lettered to that queue’s DLQ', async () => {
    const { bus, store } = busWith(1);
    bus.subscribe(
      'purge_rows',
      async () => {
        throw new Error('x');
      },
      { subscriber: 'collab.purge' },
    );
    await bus.dispatch(msgOf('purge_rows'), { ...fakeCtx(), queue: 'wb_maintenance' });
    expect(store.dlq).toEqual([{ dlq: DEFAULT_JOBS_CONFIG.dlqOf.wb_maintenance, dead: expect.objectContaining({ queue: 'wb_maintenance' }) }]);
  });

  test('the wb_events consumer covers every wb_events kind and only dispatches', async () => {
    const { bus } = busWith();
    const seen: string[] = [];
    bus.subscribe('row.created', async (m) => void seen.push(m.kind), { subscriber: 'd' });
    const consumer = new WbEventsConsumer(bus);
    await expect(consumer.handle(msgOf('row.created'), fakeCtx())).resolves.toEqual({ failed: [], dead: [] });
    expect(seen).toEqual(['row.created']);
    const wbEventsKinds = Object.entries(QUEUE_OF_KIND).filter(([, q]) => q === 'wb_events').map(([k]) => k);
    expect(WbEventsConsumer.kinds).toEqual(wbEventsKinds);
  });

  test('a failed listener\'s afterCommit callbacks are dropped, a successful one\'s are kept, in order', async () => {
    const { bus } = busWith(3);
    const ran: string[] = [];
    const ctx = fakeCtx();
    bus.subscribe('e.k', async (_m, c) => c.afterCommit(() => void ran.push('a')), { subscriber: 'a' });
    bus.subscribe(
      'e.k',
      async (_m, c) => {
        c.afterCommit(() => void ran.push('b-lost'));
        throw new Error('listener failed');
      },
      { subscriber: 'b' },
    );
    bus.subscribe('e.k', async (_m, c) => c.afterCommit(() => void ran.push('c')), { subscriber: 'c' });
    await bus.dispatch(msgOf('e.k'), ctx);
    for (const fn of closeAfterCommit(ctx.tx)) await fn();
    expect(ran).toEqual(['a', 'c']);
  });
});
