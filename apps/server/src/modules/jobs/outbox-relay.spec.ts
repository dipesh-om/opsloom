import type { Env } from '../../config/env';
import { fakeDb } from './bullmq-test-harness';
import { BullmqTransport } from './bullmq-transport';
import { OutboxRelay, RELAY_BATCH } from './outbox-relay';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const ENV = { WORKER_MODE: 'all' } as Env;

const row = (id: string, generation = 0, delay_ms = 0) => ({ workspace_id: WS, id, generation, message: { workspaceId: WS, id }, delay_ms });

describe('[platform] OutboxRelay (relay selection, outbox -> BullMQ)', () => {
  test('claims through private.queue_outbox_claim with the queue, the 60 s horizon and the batch cap', async () => {
    const h = fakeDb();
    const t = new BullmqTransport();
    await new OutboxRelay(h.db, ENV, t).relayOnce();
    const sel = h.stmts().find((s) => s.sql.includes('private.queue_outbox_claim'))!;
    // the claim (pending, due within the horizon, oldest first, skip locked) lives in the definer function; the relay passes its knobs
    expect(sel.sql).toContain('from private.queue_outbox_claim(');
    expect(sel.sql).not.toContain('public.queue_outbox');
    expect(sel.params).toEqual(['wb_jobs', 60, RELAY_BATCH]);
  });

  test('walks every outbox queue: five claims per pass, nothing added when nothing is due', async () => {
    const h = fakeDb();
    const t = new BullmqTransport();
    const add = jest.spyOn(t, 'addBulk').mockResolvedValue();
    expect(await new OutboxRelay(h.db, ENV, t).relayOnce()).toBe(0);
    expect(h.stmts().filter((s) => s.sql.includes('private.queue_outbox_claim'))).toHaveLength(5);
    expect(add).not.toHaveBeenCalled();
  });

  test('adds claimed rows with their delay, then marks them dispatched in the same transaction', async () => {
    let served = false;
    const h = fakeDb((s) => {
      if (s.includes('private.queue_outbox_claim') && !served) {
        served = true;
        return [row('id-1', 0, 0), row('id-2', 3, 2500.4)];
      }
      return [];
    });
    const t = new BullmqTransport();
    const calls: string[] = [];
    const add = jest.spyOn(t, 'addBulk').mockImplementation(async () => {
      calls.push(`add@stmts=${h.stmts().length}`);
    });
    const moved = await new OutboxRelay(h.db, ENV, t).relayOnce();
    expect(moved).toBe(2);
    expect(add).toHaveBeenCalledTimes(1);
    const [queue, rows] = add.mock.calls[0];
    expect(queue).toBe('wb_jobs');
    expect(rows.map((r) => [r.id, r.generation, r.delayMs])).toEqual([['id-1', 0, 0], ['id-2', 3, 2500.4]]);
    const update = h.stmts().find((s) => s.sql.includes('private.queue_outbox_mark_dispatched'))!;
    expect(update.sql).not.toContain('public.queue_outbox');
    expect(update.params).toEqual([[WS, WS], ['id-1', 'id-2'], [0, 3]]);
    // order: select, addBulk, then the update (marked dispatched only after the add resolved), one commit
    expect(calls).toEqual(['add@stmts=1']);
    expect(h.commits()).toBeGreaterThanOrEqual(1);
  });

  test('a failed add rolls the claim back: no dispatched mark; the error propagates after the other queues ran', async () => {
    let n = 0;
    const h = fakeDb((s) => (s.includes('private.queue_outbox_claim') && n++ === 0 ? [row('id-1')] : []));
    const t = new BullmqTransport();
    jest.spyOn(t, 'addBulk').mockRejectedValue(new Error('redis down'));
    await expect(new OutboxRelay(h.db, ENV, t).relayOnce()).rejects.toThrow('redis down');
    expect(h.stmts().some((s) => s.sql.includes('queue_outbox_mark_dispatched'))).toBe(false);
    expect(h.rollbacks()).toBe(1);
    expect(h.stmts().filter((s) => s.sql.includes('private.queue_outbox_claim'))).toHaveLength(5);
  });

  test('is inert outside a worker process', () => {
    const h = fakeDb();
    const t = new BullmqTransport();
    expect(new OutboxRelay(h.db, ENV, t).enabled).toBe(true);
    expect(new OutboxRelay(h.db, { ...ENV, WORKER_MODE: 'api' } as Env, t).enabled).toBe(false);
    const inert = new OutboxRelay(h.db, { ...ENV, WORKER_MODE: 'api' } as Env, t);
    inert.onApplicationBootstrap();
    expect(h.log).toHaveLength(0); // nothing touched
    return inert.stop();
  });
});
