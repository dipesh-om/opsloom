import type { QueueMessage } from '@wb/types';
import { CalcBackfillConsumer, CalcBackfillProducer } from './calc-backfill.consumer';

const ID = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const msg = (payload: unknown): QueueMessage => ({ workspaceId: ID, kind: 'calc_backfill', jobId: ID, idempotencyKey: 'k', depth: 0, rootRunId: null, payload });
const good = { tableId: ID, columnId: ID, runId: ID, calcHash: 'a'.repeat(32), afterId: null };
const consumer = () => new CalcBackfillConsumer({} as never, {} as never, {} as never, {} as never);

describe('[rules] calc_backfill consumer', () => {
  test('a well-formed payload prepares an idempotent request', async () => {
    const p = await consumer().prepare({} as never, msg(good));
    expect(p.idempotent).toBe(true);
    expect(p.requestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each([
    ['null', null],
    ['a table id that is not a uuid', { ...good, tableId: 'x' }],
    ['a column id that is not a uuid', { ...good, columnId: "1'; drop table x; --" }],
    ['a run id that is not a uuid', { ...good, runId: undefined }],
    ['a calc hash that is not an md5', { ...good, calcHash: 'zz' }],
    ['a cursor that is not a uuid', { ...good, afterId: 'nope' }],
  ])('a payload with %s is dropped: it sets no state and performs nothing', async (_n, payload) => {
    const c = consumer();
    const prepared = await c.prepare({} as never, msg(payload));
    await expect(c.perform(prepared, { requestId: 'r', signal: new AbortController().signal } as never)).resolves.toBeUndefined();
  });

  test('the defaults are 5,000 ids per page, 100 rows per transaction and a 25 s budget', () => {
    expect(consumer().config).toEqual({ pageSize: 5_000, chunkSize: 100, budgetMs: 25_000 });
  });

  test('a perform that was skipped (reconcile) is a recorded retry', async () => {
    expect(await consumer().finish({} as never, { reconcile: true, reason: 'stale_in_flight' })).toEqual({ retryInSeconds: 1 });
    expect(await consumer().finish({} as never, undefined)).toEqual({ ok: true });
  });

  test('a message of a malformed payload that dies does not throw from onDead', async () => {
    await expect(consumer().onDead(msg(null), 'boom', {} as never)).resolves.toBeUndefined();
  });

  test('the producer is a class of its own (the seam tests replace)', () => {
    expect(new CalcBackfillProducer({} as never)).toHaveProperty('enqueue');
  });
});
