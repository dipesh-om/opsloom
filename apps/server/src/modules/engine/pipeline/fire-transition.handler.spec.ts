import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import type { JobRow } from '../jobs/engine-jobs.service';
import { FireTransitionHandler } from './fire-transition.handler';
import type { PipelineService } from './pipeline.service';

const RUN = '0197a3b4-0000-7000-8000-000000000001';
const tx = null as unknown as Transaction<DB>;
const job = (payload: Record<string, unknown>): JobRow =>
  ({ workspaceId: '0197a3b4-0000-7000-8000-000000000002', idempotencyKey: `${RUN}:2:fallback`, attempts: 0, maxAttempts: 3, payload }) as unknown as JobRow;
const handler = new FireTransitionHandler({} as PipelineService);
const base = { runId: RUN, key: 'mark_failed', input: {}, trigger: 'fallback', lockVersion: 2 };

describe('[engine] fire_transition job: the origin of a fallback', () => {
  test('a fallback carries the failed transition and its code to the fire', async () => {
    const p = await handler.prepare(tx, job({ ...base, failedTransition: 'finish_sync', failureCode: 'checks_failed' }));
    expect(p.request.fallbackOf).toEqual({ failedTransition: 'finish_sync', code: 'checks_failed' });
  });

  test('an emitter fallback names neither, and a timer fire has no origin at all', async () => {
    expect((await handler.prepare(tx, job(base))).request.fallbackOf).toEqual({});
    const timer = await handler.prepare(tx, job({ runId: RUN, key: 'nudge', input: {}, trigger: 'timer' }));
    expect(timer.request.fallbackOf).toBeUndefined();
    // a timer payload cannot dress as a fallback
    const dressed = await handler.prepare(tx, job({ runId: RUN, key: 'nudge', input: {}, trigger: 'timer', failedTransition: 'x', failureCode: 'y' }));
    expect(dressed.request.fallbackOf).toBeUndefined();
  });

  test('data that is not a short text is ignored, never trusted or thrown on', async () => {
    const p = await handler.prepare(tx, job({ ...base, failedTransition: { evil: 1 }, failureCode: 'x'.repeat(201) }));
    expect(p.request.fallbackOf).toEqual({});
    const empty = await handler.prepare(tx, job({ ...base, failedTransition: '', failureCode: 7 }));
    expect(empty.request.fallbackOf).toEqual({});
  });

  test('the origin does not change the idempotency hash (a redelivery of the same fire is the same fire)', async () => {
    const a = await handler.prepare(tx, job(base));
    const b = await handler.prepare(tx, job({ ...base, failedTransition: 'finish_sync', failureCode: 'checks_failed' }));
    expect(a.requestHash).toBe(b.requestHash);
  });
});
