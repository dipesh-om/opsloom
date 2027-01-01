import { RateLimitService } from './ratelimit.service';
import { RATE_LIMIT_EVENTS_CAPACITY, RateLimitEvents, describeBucketKey } from './rate-limit-events';

describe('[platform] recent 429 ring', () => {
  test('bucket keys become a class, never an id', () => {
    expect(describeBucketKey('api')).toEqual({ kind: 'workspace', label: 'workspace' });
    expect(describeBucketKey('user:u-123')).toEqual({ kind: 'user', label: 'user' });
    expect(describeBucketKey('apikey:k-9')).toEqual({ kind: 'api_key', label: 'api key' });
    expect(describeBucketKey('route:export:user:u-123')).toEqual({ kind: 'route', label: 'export' });
    expect(describeBucketKey('route:login')).toEqual({ kind: 'route', label: 'login' });
    expect(describeBucketKey('host-verify')).toEqual({ kind: 'host_verify', label: 'host verification' });
    expect(describeBucketKey('inflow:preview')).toEqual({ kind: 'inflow', label: 'preview' });
    expect(describeBucketKey('inflow:11111111-2222-3333-4444-555555abcdef')).toEqual({ kind: 'inflow', label: 'connection …abcdef' });
    expect(describeBucketKey('inflow_webhook:11111111-2222-3333-4444-555555abcdef')).toEqual({ kind: 'inflow', label: 'webhook …abcdef' });
    expect(describeBucketKey('inflow_webhook_auth:11111111-2222-3333-4444-555555abcdef')).toEqual({ kind: 'inflow', label: 'webhook auth …abcdef' });
    expect(describeBucketKey('integrations:11111111-2222-3333-4444-555555abcdef')).toEqual({ kind: 'integration', label: 'operation …abcdef' });
  });

  test('newest first, bounded: the oldest are dropped', () => {
    const e = new RateLimitEvents();
    for (let i = 0; i < RATE_LIMIT_EVENTS_CAPACITY + 5; i++) e.record('ws', 'api', i + 1, new Date(2026, 9, 13, 10, 0, i));
    const r = e.recent();
    expect(r).toHaveLength(RATE_LIMIT_EVENTS_CAPACITY);
    expect(r[0]!.retryAfterSeconds).toBe(RATE_LIMIT_EVENTS_CAPACITY + 5);
    expect(r.at(-1)!.retryAfterSeconds).toBe(6);
  });

  test('an event carries the workspace, the class and Retry-After, and no key id', () => {
    const e = new RateLimitEvents();
    e.record('ws-1', 'apikey:secret-key-id', 12);
    expect(e.recent()[0]).toMatchObject({ workspaceId: 'ws-1', kind: 'api_key', retryAfterSeconds: 12 });
    expect(JSON.stringify(e.recent())).not.toContain('secret-key-id');
  });
});

describe('[platform] RateLimitService records every denial (SP1-04)', () => {
  const take = (allowed: boolean, events: RateLimitEvents) => {
    const db = { withWorker: async () => ({ allowed, retryAfterSeconds: allowed ? 0 : 7 }) };
    return new RateLimitService(db as never, events).take('ws-1', 'route:webhook', { capacity: 1, refillPerMinute: 1 });
  };

  test('a denied take is kept whoever called it; an allowed one is not', async () => {
    const events = new RateLimitEvents();
    expect((await take(true, events)).allowed).toBe(true);
    expect(events.recent()).toEqual([]);
    expect((await take(false, events)).allowed).toBe(false);
    expect(events.recent()).toEqual([expect.objectContaining({ workspaceId: 'ws-1', kind: 'route', label: 'webhook', retryAfterSeconds: 7 })]);
  });
});
