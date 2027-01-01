import { Logger } from '@nestjs/common';
import { ReplicaRouter, type RouterPoolClientLike, type RouterPoolLike } from './replica-router';

type Respond = (sqlText: string, params?: unknown[]) => unknown[] | undefined;

/** A fake `pg` pool: one client per `connect()`, `respond` decides the rows (undefined = empty). */
function fakePool(respond: Respond = () => undefined): RouterPoolLike {
  const client: RouterPoolClientLike = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) {
      return { rows: (respond(text.trim(), params) ?? []) as T[] };
    },
    release() {},
  };
  return { connect: async () => client };
}

/** The primary pool: answers `pg_current_wal_lsn()` and the `ddl_in_progress` flag select; everything else (begin, set_config, commit) is a no-op. */
function primaryPool(lsn: string, ddlFlags: Record<string, boolean> = {}): RouterPoolLike {
  return fakePool((sqlText, params) => {
    if (/pg_current_wal_lsn/.test(sqlText)) return [{ lsn }];
    if (/data_tables where workspace_id/.test(sqlText)) return [{ exists: ddlFlags[(params?.[0] as string) ?? ''] === true }];
    return undefined;
  });
}

interface Reading {
  replayLsn: string;
  lagSeconds?: number;
  inRecovery?: boolean;
}

/** A replica pool: each probe consumes the next `reading` (the last one repeats), counting probe calls. */
function replicaPool(readings: Reading[]): { pool: RouterPoolLike; calls: () => number } {
  let i = 0;
  let calls = 0;
  const pool = fakePool((sqlText) => {
    if (/pg_is_in_recovery/.test(sqlText)) {
      calls++;
      const r = readings[Math.min(i, readings.length - 1)];
      if (i < readings.length - 1) i++;
      return [{ in_recovery: r.inRecovery ?? true, replay_lsn: r.replayLsn, lag_seconds: r.lagSeconds ?? 0 }];
    }
    return undefined;
  });
  return { pool, calls: () => calls };
}

describe('[platform] replica router', () => {
  test('none configured → primary, reason none_configured', async () => {
    const router = new ReplicaRouter({ replicas: [], primaryPool: primaryPool('0/1000') });
    await expect(router.pick(null)).resolves.toMatchObject({ target: 'primary', reason: 'none_configured' });
    expect(router.configured).toBe(false);
  });

  test('replica at or past minLsn → replica; behind → primary lsn_behind', async () => {
    const replica = replicaPool([{ replayLsn: '0/3000' }]);
    const router = new ReplicaRouter({ replicas: [{ id: 'r1', pool: replica.pool }], primaryPool: primaryPool('0/9000') });
    await expect(router.pick('0/2000')).resolves.toMatchObject({ target: 'replica', replicaId: 'r1', reason: 'ok' });
    await expect(router.pick('0/4000')).resolves.toMatchObject({ target: 'primary', reason: 'lsn_behind' });
  });

  test('LSNs compare numerically (1/0 > 0/FFFFFFFF)', async () => {
    const ahead = replicaPool([{ replayLsn: '1/0' }]);
    const aheadRouter = new ReplicaRouter({ replicas: [{ id: 'r1', pool: ahead.pool }], primaryPool: primaryPool('F/FFFFFFFF') });
    await expect(aheadRouter.pick('0/FFFFFFFF')).resolves.toMatchObject({ target: 'replica', reason: 'ok' });

    const behind = replicaPool([{ replayLsn: '0/FFFFFFFF' }]);
    const behindRouter = new ReplicaRouter({ replicas: [{ id: 'r1', pool: behind.pool }], primaryPool: primaryPool('F/FFFFFFFF') });
    await expect(behindRouter.pick('1/0')).resolves.toMatchObject({ target: 'primary', reason: 'lsn_behind' });
  });

  test('lag > 2 s → primary lag, out of rotation for 30 s, back after 30 s and a passing probe', async () => {
    const clock = { t: 0 };
    let call = 0;
    const replica = fakePool((sqlText) => {
      if (/pg_is_in_recovery/.test(sqlText)) {
        call++;
        return call === 1 ? [{ in_recovery: true, replay_lsn: '0/1000', lag_seconds: 3 }] : [{ in_recovery: true, replay_lsn: '0/5000', lag_seconds: 0 }];
      }
      return undefined;
    });
    const router = new ReplicaRouter({ replicas: [{ id: 'r1', pool: replica }], primaryPool: primaryPool('0/5000'), now: () => clock.t });

    await expect(router.pick(null)).resolves.toMatchObject({ target: 'primary', reason: 'lag' });
    expect(router.status()).toEqual([{ id: 'r1', inRotation: false, lagSeconds: 3 }]);
    expect(call).toBe(1);

    clock.t += 10_000; // still within the 30 s window
    await expect(router.pick(null)).resolves.toMatchObject({ target: 'primary', reason: 'lag' });
    expect(call).toBe(1); // no reprobe while down

    clock.t += 21_000; // > 30 s total
    await expect(router.pick(null)).resolves.toMatchObject({ target: 'replica', replicaId: 'r1', reason: 'ok' });
    expect(call).toBe(2);
    expect(router.status()).toEqual([{ id: 'r1', inRotation: true, lagSeconds: 0 }]);
  });

  test('replay LSN cache is refreshed when older than 250 ms and minLsn is newer', async () => {
    const clock = { t: 0 };
    const replica = replicaPool([{ replayLsn: '0/3000' }]);
    const router = new ReplicaRouter({ replicas: [{ id: 'r1', pool: replica.pool }], primaryPool: primaryPool('0/9000'), now: () => clock.t });

    await router.pick('0/2000'); // never probed → always refreshes
    expect(replica.calls()).toBe(1);

    clock.t += 100; // < 250 ms, minLsn not newer than the cached replay
    await router.pick('0/2000');
    expect(replica.calls()).toBe(1);

    clock.t += 200; // 300 ms since the last probe, and 0/3500 is newer than the cached 0/3000
    await router.pick('0/3500');
    expect(replica.calls()).toBe(2);
  });

  test('(Rev 7b F13) a forged huge minLsn is clamped to the primary LSN, so a caught-up replica is still used', async () => {
    const debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    try {
      const replica = replicaPool([{ replayLsn: '0/5000' }]);
      const router = new ReplicaRouter({ replicas: [{ id: 'r1', pool: replica.pool }], primaryPool: primaryPool('0/5000') });
      const result = await router.pick('FFFFFFFF/FFFFFFFF', { workspaceId: 'ws-a' });
      expect(result).toMatchObject({ target: 'replica', reason: 'ok' });
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('min_lsn_clamped'));
      const call = debugSpy.mock.calls.find(([m]) => typeof m === 'string' && m.includes('min_lsn_clamped'));
      expect(call?.[0]).toContain('"given":"FFFFFFFF/FFFFFFFF"');
      expect(call?.[0]).toContain('"clamped":"0/5000"');
    } finally {
      debugSpy.mockRestore();
    }
  });

  test('(Rev 7b F13) the primary LSN used for clamping is at most 1 s old', async () => {
    const clock = { t: 0 };
    let primaryCalls = 0;
    const primary = fakePool((sqlText) => {
      if (/pg_current_wal_lsn/.test(sqlText)) {
        primaryCalls++;
        return [{ lsn: '0/5000' }];
      }
      return undefined;
    });
    const replica = replicaPool([{ replayLsn: '0/5000' }]);
    const router = new ReplicaRouter({ replicas: [{ id: 'r1', pool: replica.pool }], primaryPool: primary, now: () => clock.t });

    await router.pick('0/1000');
    expect(primaryCalls).toBe(1);

    await router.pick('0/1000'); // < 1 s since the last primary-LSN read
    expect(primaryCalls).toBe(1);

    clock.t += 1_100;
    await router.pick('0/1000');
    expect(primaryCalls).toBe(2);
  });

  test('primaryLsn({ fresh: true }) bypasses the cache and never falls back to a stale value', async () => {
    let lsn = '0/5000';
    let fail = false;
    let calls = 0;
    const primary = fakePool((sqlText) => {
      if (!/pg_current_wal_lsn/.test(sqlText)) return undefined;
      calls++;
      if (fail) throw new Error('down');
      return [{ lsn }];
    });
    const router = new ReplicaRouter({ replicas: [], primaryPool: primary, now: () => 0 });
    await expect(router.primaryLsn()).resolves.toBe('0/5000');
    lsn = '0/6000';
    await expect(router.primaryLsn()).resolves.toBe('0/5000'); // cached
    await expect(router.primaryLsn({ fresh: true })).resolves.toBe('0/6000');
    await expect(router.primaryLsn()).resolves.toBe('0/6000'); // the fresh read refreshed the cache
    expect(calls).toBe(2);
    fail = true;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await expect(router.primaryLsn({ fresh: true })).rejects.toThrow(/unavailable/);
      await expect(router.primaryLsn()).resolves.toBe('0/6000'); // the cached path keeps its old value
    } finally {
      warn.mockRestore();
    }
  });

  test('(Rev 7b F11) a workspace with a table in ddl_in_progress reads from the primary; another workspace does not', async () => {
    const replica = replicaPool([{ replayLsn: '0/5000' }]);
    const router = new ReplicaRouter({
      replicas: [{ id: 'r1', pool: replica.pool }],
      primaryPool: primaryPool('0/5000', { 'ws-a': true, 'ws-b': false }),
    });
    await expect(router.pick(null, { workspaceId: 'ws-a' })).resolves.toMatchObject({ target: 'primary', reason: 'ddl_in_progress' });
    await expect(router.pick(null, { workspaceId: 'ws-b' })).resolves.toMatchObject({ target: 'replica', reason: 'ok' });
  });

  test('(Rev 7b F11) ddl_in_progress flag is cached ≤ 1 s', async () => {
    const clock = { t: 0 };
    let flag = true;
    let calls = 0;
    const primary = fakePool((sqlText, params) => {
      if (/pg_current_wal_lsn/.test(sqlText)) return [{ lsn: '0/5000' }];
      if (/data_tables where workspace_id/.test(sqlText)) {
        calls++;
        return [{ exists: (params?.[0] as string) === 'ws-a' && flag }];
      }
      return undefined;
    });
    const replica = replicaPool([{ replayLsn: '0/5000' }]);
    const router = new ReplicaRouter({ replicas: [{ id: 'r1', pool: replica.pool }], primaryPool: primary, now: () => clock.t });

    await expect(router.pick(null, { workspaceId: 'ws-a' })).resolves.toMatchObject({ reason: 'ddl_in_progress' });
    flag = false; // cleared, but the cache still holds the old value
    await expect(router.pick(null, { workspaceId: 'ws-a' })).resolves.toMatchObject({ reason: 'ddl_in_progress' });
    expect(calls).toBe(1);

    clock.t += 1_100;
    await expect(router.pick(null, { workspaceId: 'ws-a' })).resolves.toMatchObject({ target: 'replica', reason: 'ok' });
    expect(calls).toBe(2);
  });

  test('(Rev 7b F11) replayedPast is true only when every in-rotation replica replayed the LSN', async () => {
    const r1 = replicaPool([{ replayLsn: '0/3000' }]);
    const r2 = replicaPool([{ replayLsn: '0/2000' }, { replayLsn: '0/3000' }]);
    const router = new ReplicaRouter({
      replicas: [
        { id: 'r1', pool: r1.pool },
        { id: 'r2', pool: r2.pool },
      ],
      primaryPool: primaryPool('0/5000'),
    });
    expect(await router.replayedPast('0/2800')).toBe(false);
    expect(await router.replayedPast('0/2800')).toBe(true);
  });

  test('replayedPast is true when no replica is configured', async () => {
    const router = new ReplicaRouter({ replicas: [], primaryPool: primaryPool('0/5000') });
    expect(await router.replayedPast('0/2800')).toBe(true);
  });

  test('markDown takes a replica out of rotation for 30 s', async () => {
    const clock = { t: 0 };
    const replica = replicaPool([{ replayLsn: '0/5000' }]);
    const router = new ReplicaRouter({ replicas: [{ id: 'r1', pool: replica.pool }], primaryPool: primaryPool('0/5000'), now: () => clock.t });
    router.markDown('r1', 'unhealthy');
    await expect(router.pick(null)).resolves.toMatchObject({ target: 'primary', reason: 'unhealthy' });
    clock.t += 30_001;
    await expect(router.pick(null)).resolves.toMatchObject({ target: 'replica', reason: 'ok' });
  });

  test('round-robins among eligible replicas', async () => {
    const r1 = replicaPool([{ replayLsn: '0/5000' }]);
    const r2 = replicaPool([{ replayLsn: '0/5000' }]);
    const router = new ReplicaRouter({
      replicas: [
        { id: 'r1', pool: r1.pool },
        { id: 'r2', pool: r2.pool },
      ],
      primaryPool: primaryPool('0/5000'),
    });
    const first = await router.pick(null);
    const second = await router.pick(null);
    expect(first.replicaId).not.toBe(second.replicaId);
  });
});
