import 'reflect-metadata';
import { DeadJobError } from '../../jobs/dead-job.error';
import { buildRegistry, consumerMetadataOf } from '../../jobs/consumer.decorator';
import { DEFAULT_JOBS_CONFIG } from '../../jobs/jobs.config';
import { PerformTimeoutError } from '../../jobs/three-phase';
import { RetryLaterError } from '../../jobs/retry-later.error';
import { QUEUE_OF_KIND } from '../../jobs/queues';
import {
  ENGINE_JOB_KINDS,
  EngineJobRunner,
  JobFailure,
  deadlineSignal,
  failureToQueueError,
  handlerFor,
  registerEngineHandler,
  registerTrackEngineHandler,
} from './engine-job-runner';

// Pure parts of Task 6's runner. The ledger behaviour (done once, backoff, dead, retry endpoint) runs against the real
// runner and database in test/integration/engine_jobs.int-spec.ts.
describe('[engine] job runner (unit)', () => {
  test('JobFailure retryable → policyRetry: the default policy defers to N\'s backoff, an upstream retry-after is the floor', () => {
    for (const prior of [0, 1, 5]) {
      const e = failureToQueueError(new JobFailure('x'), prior) as RetryLaterError;
      expect(e).toBeInstanceOf(RetryLaterError);
      expect(e).toMatchObject({ delaySeconds: 0, replaceBackoff: false, countsAsAttempt: true, message: 'x' });
    }
    expect((failureToQueueError(new JobFailure('x', { retryAfterSeconds: 90 }), 0) as RetryLaterError).delaySeconds).toBe(90);
    const fixed = failureToQueueError(new JobFailure('x'), 2, { max: 3, backoff: 'fixed', baseSeconds: 7 }) as RetryLaterError;
    expect(fixed).toMatchObject({ delaySeconds: 7, replaceBackoff: true });
  });

  test('JobFailure permanent → DeadJobError; any other error goes to N unchanged', () => {
    const dead = failureToQueueError(new JobFailure('nope', { permanent: true }), 0);
    expect(dead).toBeInstanceOf(DeadJobError);
    expect((dead as Error).message).toBe('nope');
    const bug = new TypeError('bug');
    expect(failureToQueueError(bug, 0)).toBe(bug);
  });

  test('an aborted handler (deadline) is a retryable failure, not a bug', () => {
    const e = failureToQueueError(Object.assign(new Error('aborted'), { name: 'AbortError' }), 0);
    expect(e).toBeInstanceOf(RetryLaterError);
  });

  test('three-phase handlers: prepare null acks; perform/finish delegate; perform outside a transaction; errors are mapped', async () => {
    const prepared = { requestHash: 'h', idempotent: true, idempotencyKey: 'k', request: {}, retry: { max: 3, backoff: 'fixed' as const, baseSeconds: 4 } };
    const h = {
      prepare: jest.fn(async () => prepared),
      perform: jest.fn(async () => {
        throw new JobFailure('upstream');
      }),
      finish: jest.fn(async () => ({ retryInSeconds: 9 })),
    };
    registerEngineHandler('webhook', h);
    const row = { id: 'j', workspaceId: 'w', kind: 'webhook', attempts: 2 };
    const ledger = { load: jest.fn(async () => row) };
    const runner = new EngineJobRunner(ledger as never, DEFAULT_JOBS_CONFIG);
    const msg = { workspaceId: 'w', kind: 'webhook', jobId: 'j' } as never;
    const p = await runner.prepare({} as never, msg, { requestId: 'r' } as never);
    expect(p).toBe(prepared);
    const ctx = { signal: new AbortController().signal, idempotencyKey: 'k' } as never;
    await expect(runner.perform(p!, ctx)).rejects.toMatchObject({ name: 'RetryLaterError', delaySeconds: 4, replaceBackoff: true });
    expect(h.perform).toHaveBeenCalledWith(prepared, ctx);
    // a normal result passes through unchanged
    await expect(runner.finish({} as never, { ok: 1 }, msg, { requestId: 'r' } as never)).resolves.toEqual({ retryInSeconds: 9 });
    // a Reconcile runs the kind's finish, then the runner forces the job dead whatever finish returned
    await expect(runner.finish({} as never, { reconcile: true, reason: 'stale_in_flight' }, msg, { requestId: 'r' } as never)).resolves.toEqual({
      reason: 'reconcile_failed',
      runOnFailure: false,
    });
    expect(h.finish).toHaveBeenLastCalledWith({}, row, { reconcile: true, reason: 'stale_in_flight' }, expect.objectContaining({ workspaceId: 'w' }));
    h.prepare.mockResolvedValueOnce(null as never);
    expect(await runner.prepare({} as never, msg, { requestId: 'r' } as never)).toBeNull();
  });

  test('an aborted non-idempotent perform stays in_flight (PerformTimeoutError); an aborted idempotent one retries', async () => {
    const abort = new AbortController();
    const boom = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const mk = (idempotent: boolean) => ({
      prepare: jest.fn(async () => ({ requestHash: 'h', idempotent, idempotencyKey: 'k', request: {} })),
      perform: jest.fn(async () => {
        abort.abort();
        throw boom;
      }),
      finish: jest.fn(),
    });
    const runner = new EngineJobRunner({ load: async () => ({ attempts: 0 }) } as never, DEFAULT_JOBS_CONFIG);
    const msg = { workspaceId: 'w', kind: 'webhook', jobId: 'j' } as never;
    registerEngineHandler('webhook', mk(false));
    const p = (await runner.prepare({} as never, msg, { requestId: 'r' } as never))!;
    await expect(runner.perform(p, { signal: abort.signal } as never)).rejects.toBeInstanceOf(PerformTimeoutError);
    registerEngineHandler('webhook', mk(true));
    const q = (await runner.prepare({} as never, msg, { requestId: 'r' } as never))!;
    await expect(runner.perform(q, { signal: abort.signal } as never)).rejects.toBeInstanceOf(RetryLaterError);
  });

  test('exponential policy: a perform failure with attempts=2 is failure number 3 (Math.random mocked)', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    registerEngineHandler('webhook', {
      prepare: async () => ({ requestHash: 'h', idempotent: true, idempotencyKey: 'k', request: {}, retry: { max: 5, backoff: 'exponential' as const, baseSeconds: 10 } }),
      perform: async () => {
        throw new JobFailure('503');
      },
      finish: jest.fn(),
    });
    const runner = new EngineJobRunner({ load: async () => ({ attempts: 2 }) } as never, DEFAULT_JOBS_CONFIG);
    const msg = { workspaceId: 'w', kind: 'webhook', jobId: 'j' } as never;
    const p = (await runner.prepare({} as never, msg, { requestId: 'r' } as never))!;
    // n = attempts + 1 = 3: floor(0.5 * min(3600, 10 * 2^3)) = 40
    await expect(runner.perform(p, { signal: new AbortController().signal } as never)).rejects.toMatchObject({ delaySeconds: 40, replaceBackoff: true });
    jest.restoreAllMocks();
  });

  test('the runner is the sole wb_jobs consumer: all eight kinds, valid for N\'s registry (three-phase shape)', () => {
    const runner = new EngineJobRunner(undefined as never, DEFAULT_JOBS_CONFIG);
    const meta = consumerMetadataOf(runner)!;
    expect(meta.queue).toBe('wb_jobs');
    expect([...meta.opts.kinds].sort()).toEqual(Object.keys(QUEUE_OF_KIND).filter((k) => QUEUE_OF_KIND[k] === 'wb_jobs').sort());
    expect([...ENGINE_JOB_KINDS].sort()).toEqual([...meta.opts.kinds].sort());
    expect(() => buildRegistry([{ queue: meta.queue, opts: meta.opts, handler: runner }], DEFAULT_JOBS_CONFIG)).not.toThrow();
  });

  test('registerEngineHandler accepts a function or a {handle} object; the last registration wins', () => {
    const fn = jest.fn();
    registerEngineHandler('notify', fn);
    expect(handlerFor('notify')).toBeDefined();
    const obj = { handle: jest.fn() };
    registerEngineHandler('notify', obj);
    expect(handlerFor('notify')).toBe(obj);
    expect(handlerFor('timer')).toBeUndefined();
  });

  test('registerEngineHandler rejects a partial three-phase object without handle', () => {
    expect(() => registerEngineHandler('notify', { prepare: jest.fn(), perform: jest.fn() } as never)).toThrow(/all of prepare, perform and finish/);
    expect(() => registerEngineHandler('notify', { finish: jest.fn() } as never)).toThrow(/all of prepare/);
    expect(() => registerEngineHandler('notify', { handle: jest.fn(), prepare: jest.fn() } as never)).not.toThrow();
  });

  test('registerTrackEngineHandler refuses to replace an existing kind (a core one or another class\'s); the same class may re-register', () => {
    const phases = () => ({ prepare: jest.fn(), perform: jest.fn(), finish: jest.fn() });
    class Reconcile {
      prepare = jest.fn();
      perform = jest.fn();
      finish = jest.fn();
    }
    class Impostor extends Reconcile {}
    // a core kind (registered by the engine) is never replaced through the façade wrapper
    registerEngineHandler('notify', { handle: jest.fn() });
    const core = handlerFor('notify');
    expect(() => registerTrackEngineHandler('notify', phases())).toThrow(/may not replace/);
    expect(handlerFor('notify')).toBe(core);
    // a track's own kind: first registration works, a different handler class is refused, a new instance of the same class (a second app context) replaces
    const first = new Reconcile();
    registerTrackEngineHandler('payments.reconcile', first);
    expect(handlerFor('payments.reconcile')).toBe(first);
    expect(() => registerTrackEngineHandler('payments.reconcile', new Impostor())).toThrow(/may not replace/);
    expect(() => registerTrackEngineHandler('payments.reconcile', phases())).toThrow(/may not replace/);
    expect(handlerFor('payments.reconcile')).toBe(first);
    const again = new Reconcile();
    registerTrackEngineHandler('payments.reconcile', again);
    expect(handlerFor('payments.reconcile')).toBe(again);
  });

  test('deadlineSignal aborts at the deadline and can be cleared', async () => {
    const a = deadlineSignal(20);
    expect(a.signal.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(a.signal.aborted).toBe(true);
    const b = deadlineSignal(20);
    b.clear();
    await new Promise((r) => setTimeout(r, 60));
    expect(b.signal.aborted).toBe(false);
  });
});
