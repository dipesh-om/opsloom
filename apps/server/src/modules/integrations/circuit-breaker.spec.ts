import type { CallOutcome } from './call-phases';
import { BREAKER_OPEN_SECONDS, BREAKER_THRESHOLD, type BreakerRow, type BreakerStore, CircuitBreaker, type MutateOptions, countableOutcome } from './circuit-breaker';

const WS = '11111111-1111-4111-8111-111111111111';
const WS2 = '22222222-2222-4222-8222-222222222222';
const OP = 'mock.pincode';

/** In-memory table with the same contract as the SQL store: `now` is the store's clock (the "database" clock). */
class MemoryStore implements BreakerStore {
  rows = new Map<string, BreakerRow>();
  locked = new Set<string>();
  now = Date.parse('2026-09-30T10:00:00Z');
  private k = (ws: string, key: string) => `${ws}|${key}`;
  async read(ws: string, key: string) {
    const r = this.rows.get(this.k(ws, key));
    return r ? { ...r } : null;
  }
  async mutate(ws: string, key: string, opts: MutateOptions, fn: (row: BreakerRow | null, now: Date) => BreakerRow | null) {
    const id = this.k(ws, key);
    if (opts.lock === 'skip' && this.locked.has(id)) return 'locked' as const;
    let cur = this.rows.get(id) ?? null;
    if (!cur && opts.create) cur = { state: 'closed', consecutiveFailures: 0, openedAt: null };
    const next = fn(cur ? { ...cur } : null, new Date(this.now));
    if (next) this.rows.set(id, next);
    return 'applied' as const;
  }
}

function build() {
  const store = new MemoryStore();
  const breaker = new CircuitBreaker(store);
  return { store, breaker, tick: (s: number) => void (store.now += s * 1000), now: () => store.now };
}
const fails = async (b: CircuitBreaker, n: number, ws = WS, key = OP) => {
  for (let i = 0; i < n; i++) await b.record(ws, key, false);
};

describe('[integrations] circuit breaker state machine', () => {
  test('opens after 5 consecutive failures, not after 4 failures and a success', async () => {
    const { breaker } = build();
    expect([BREAKER_THRESHOLD, BREAKER_OPEN_SECONDS]).toEqual([5, 60]);
    await fails(breaker, 4);
    await breaker.record(WS, OP, true);
    await fails(breaker, 4);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: false });
    await fails(breaker, 1);
    expect(await breaker.check(WS, OP)).toMatchObject({ allowed: false });
  });

  test('open refuses with the remaining seconds; after 60 s exactly one probe is allowed', async () => {
    const { breaker, tick } = build();
    await fails(breaker, 5);
    tick(20);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: false, retryAfterSeconds: 40 });
    tick(39.5);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    tick(0.5);
    const results = await Promise.all(Array.from({ length: 10 }, () => breaker.check(WS, OP)));
    expect(results.filter((r) => r.allowed)).toEqual([{ allowed: true, probe: true }]);
    expect(results.filter((r) => !r.allowed)).toHaveLength(9);
    for (const r of results) if (!r.allowed) expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  test('probe success closes; probe failure reopens with a fresh opened_at', async () => {
    const { breaker, store, tick, now } = build();
    await fails(breaker, 5);
    tick(60);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: true });
    await breaker.record(WS, OP, true);
    expect(store.rows.get(`${WS}|${OP}`)).toMatchObject({ state: 'closed', consecutiveFailures: 0 });
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: false });

    await fails(breaker, 5);
    tick(60);
    expect((await breaker.check(WS, OP)).allowed).toBe(true);
    tick(3);
    await breaker.record(WS, OP, false);
    const row = store.rows.get(`${WS}|${OP}`);
    expect(row?.state).toBe('open');
    expect(row?.openedAt?.getTime()).toBe(now());
    expect(await breaker.check(WS, OP)).toEqual({ allowed: false, retryAfterSeconds: 60 });
  });

  test('ok on a closed row with no failures writes nothing; ok after failures resets the count', async () => {
    const { breaker, store } = build();
    await breaker.record(WS, OP, true);
    expect(store.rows.size).toBe(0);
    await fails(breaker, 3);
    await breaker.record(WS, OP, true);
    expect(store.rows.get(`${WS}|${OP}`)).toMatchObject({ state: 'closed', consecutiveFailures: 0 });
  });

  test('an abort never counts: before send and during the exchange both are uncountable; a plain timeout still fails', () => {
    const base = { kind: 'error', error: 'x', blocked: false, retryAfterSeconds: null, durationMs: 1 } as const;
    expect(countableOutcome({ ...base, sent: false, aborted: true })).toBeNull();
    expect(countableOutcome({ ...base, sent: true, aborted: true })).toBeNull();
    expect(countableOutcome({ ...base, sent: true })).toBe(false);
    expect(countableOutcome({ ...base, sent: false })).toBe(false);
  });

  test('4xx and success_condition false record ok; 5xx, 429 and transport errors fail; an SSRF block records nothing', () => {
    const res = (status: number): CallOutcome => ({ kind: 'response', result: { status, headers: {}, text: '', url: 'https://x.test/' } as never, durationMs: 1, retryAfterSeconds: null });
    const err = (blocked: boolean): CallOutcome => ({ kind: 'error', error: 'boom', blocked, sent: !blocked, retryAfterSeconds: null, durationMs: 1 });
    expect(countableOutcome(res(200))).toBe(true); // also what success_condition false looks like: the upstream answered
    expect(countableOutcome(res(404))).toBe(true);
    expect(countableOutcome(res(422))).toBe(true);
    expect(countableOutcome(res(500))).toBe(false);
    expect(countableOutcome(res(503))).toBe(false);
    expect(countableOutcome(res(429))).toBe(false);
    expect(countableOutcome(err(false))).toBe(false);
    expect(countableOutcome(err(true))).toBeNull();
  });

  test('a probe that never reports is replaced after 60 s', async () => {
    const { breaker, tick } = build();
    await fails(breaker, 5);
    tick(60);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: true });
    tick(30);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: false, retryAfterSeconds: 30 });
    tick(30);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: true });
  });

  test('state is keyed by workspace and operation', async () => {
    const { breaker } = build();
    await fails(breaker, 5);
    expect(await breaker.check(WS, 'mock.other')).toEqual({ allowed: true, probe: false });
    expect(await breaker.check(WS2, OP)).toEqual({ allowed: true, probe: false });
  });

  test('a row another transaction holds locked is refused (1 s), never waited for and never a probe', async () => {
    const { breaker, store, tick } = build();
    await fails(breaker, 5);
    tick(61);
    store.locked.add(`${WS}|${OP}`);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    store.locked.clear();
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: true });
  });

  test('release hands a half-open slot back: the next caller is the probe at once; a non-half-open row is untouched', async () => {
    const { breaker, store, tick } = build();
    await breaker.release(WS, OP);
    expect(store.rows.size).toBe(0);
    await fails(breaker, 5);
    tick(60);
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: true });
    expect(await breaker.check(WS, OP)).toMatchObject({ allowed: false });
    await breaker.release(WS, OP);
    expect(store.rows.get(`${WS}|${OP}`)?.state).toBe('open');
    expect(await breaker.check(WS, OP)).toEqual({ allowed: true, probe: true });
  });
});
