import { decidePrepare, isReconcile, isTransientDbError, PerformTimeoutError, performWithDeadline, type PreparedBase } from './three-phase';
import { isFinishDead, isFinishRetry } from './finish-retry';

// Track N Task 13d (Rev 7 H1, Rev 7b F2): the phase driver's pure parts.

const prepared = (over: Partial<PreparedBase> = {}): PreparedBase => ({ requestHash: 'h1', idempotent: true, ...over });

describe('[platform] three-phase job driver', () => {
  test('pending and failed jobs perform; the new request hash is stored', () => {
    expect(decidePrepare({ phase: 'pending', requestHash: null }, prepared())).toEqual({ perform: true, storeHash: true });
    expect(decidePrepare({ phase: 'failed', requestHash: 'old' }, prepared())).toEqual({ perform: true, storeHash: true });
  });

  test('an in_flight redelivery re-sends when idempotent and the request is unchanged', () => {
    expect(decidePrepare({ phase: 'in_flight', requestHash: 'h1' }, prepared())).toEqual({ perform: true, storeHash: false });
  });

  test('an in_flight redelivery reconciles when not idempotent, or when the request changed', () => {
    expect(decidePrepare({ phase: 'in_flight', requestHash: 'h1' }, prepared({ idempotent: false }))).toEqual({
      perform: false,
      reason: 'in_flight_not_idempotent',
    });
    // the hash check comes first, idempotent or not
    expect(decidePrepare({ phase: 'in_flight', requestHash: 'h0' }, prepared())).toEqual({ perform: false, reason: 'request_changed' });
    expect(decidePrepare({ phase: 'in_flight', requestHash: 'h0' }, prepared({ idempotent: false }))).toEqual({
      perform: false,
      reason: 'request_changed',
    });
  });

  test('[engine] a stale in-flight job of an idempotent operation is performed again', () => {
    expect(decidePrepare({ phase: 'reconcile', requestHash: 'h1' }, prepared())).toEqual({ perform: true, storeHash: false });
    expect(decidePrepare({ phase: 'reconcile', requestHash: null }, prepared())).toEqual({ perform: true, storeHash: false });
  });

  test('a non-idempotent job marked reconcile by reconcile_jobs is finished with stale_in_flight', () => {
    expect(decidePrepare({ phase: 'reconcile', requestHash: 'h1' }, prepared({ idempotent: false }))).toEqual({ perform: false, reason: 'stale_in_flight' });
    expect(decidePrepare({ phase: 'reconcile', requestHash: 'h0' }, prepared())).toEqual({ perform: false, reason: 'request_changed' });
  });

  test('isReconcile, isFinishRetry and isFinishDead recognise only their own shapes', () => {
    expect(isReconcile({ reconcile: true, reason: 'stale_in_flight' })).toBe(true);
    for (const v of [null, undefined, 1, 'x', {}, { reconcile: 'true' }, { reconcile: true, reason: 'other' }]) expect(isReconcile(v)).toBe(false);

    expect(isFinishRetry({ retryInSeconds: 0 })).toBe(true);
    expect(isFinishRetry({ retryInSeconds: 120 })).toBe(true);
    for (const v of [
      null,
      {},
      { retryInSeconds: -1 },
      { retryInSeconds: Number.NaN },
      { retryInSeconds: Infinity },
      { retryInSeconds: '5' },
      [120],
    ]) {
      expect(isFinishRetry(v)).toBe(false);
    }
    // a value that also means something else to the runner is not a FinishRetry
    expect(isFinishRetry({ retryInSeconds: 5, reconcile: true, reason: 'stale_in_flight' })).toBe(false);

    expect(isFinishDead({ reason: 'permanent' })).toBe(true);
    expect(isFinishDead({ reason: 'reconcile_failed', runOnFailure: false })).toBe(true);
    // strict: an ordinary result that happens to carry `reason` is not a FinishDead
    for (const v of [
      null,
      {},
      { reason: '' },
      { reason: 1 },
      { reason: 'x', ok: true },
      { reason: 'x', runOnFailure: 'no' },
      { reason: 'x', retryInSeconds: 1 },
    ]) {
      expect(isFinishDead(v)).toBe(false);
    }
  });

  test('connection, admin-shutdown and serialization errors are transient; others are not', () => {
    expect(isTransientDbError(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('could not serialize access'), { code: '40001' }))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('deadlock detected'), { code: '40P01' }))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('connection failure'), { code: '08006' }))).toBe(true);
    expect(isTransientDbError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isTransientDbError(new Error('Client has encountered a connection error and is not queryable'))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(false);
    expect(isTransientDbError(new Error('boom'))).toBe(false);
    expect(isTransientDbError('Connection terminated')).toBe(false);
  });

  test('performWithDeadline aborts the signal at the deadline and fails even if perform ignores it', async () => {
    let seen: AbortSignal | null = null;
    const never = (signal: AbortSignal) => {
      seen = signal;
      return new Promise<never>(() => undefined);
    };
    await expect(performWithDeadline(never, 30)).rejects.toThrow('perform_timeout');
    expect(seen!.aborted).toBe(true);
    await expect(performWithDeadline(async () => 7, 1000)).resolves.toBe(7);
    await expect(
      performWithDeadline(async () => {
        throw new Error('upstream');
      }, 1000),
    ).rejects.toThrow('upstream');
  });

  test('performWithDeadline uses the outcome of a perform that settles within the grace after the abort', async () => {
    const cooperative = (signal: AbortSignal) =>
      new Promise<string>((resolve) => signal.addEventListener('abort', () => setTimeout(() => resolve('unknown'), 10)));
    await expect(performWithDeadline(cooperative, 20, 500)).resolves.toBe('unknown');
    const slow = (signal: AbortSignal) =>
      new Promise<string>((resolve) => signal.addEventListener('abort', () => setTimeout(() => resolve('late'), 300)));
    await expect(performWithDeadline(slow, 20, 50)).rejects.toBeInstanceOf(PerformTimeoutError);
  });
});
