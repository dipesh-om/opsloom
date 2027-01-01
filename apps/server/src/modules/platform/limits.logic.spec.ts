import { currentTokens, sortBuckets, toBucketDTO } from './limits.logic';

const cfgs = { api: { capacity: 600, refillPerMinute: 600 }, user: { capacity: 300, refillPerMinute: 300 }, apiKey: { capacity: 300, refillPerMinute: 60 } };
const now = new Date('2026-10-13T10:00:00Z');
const ago = (s: number) => new Date(now.getTime() - s * 1000);

describe('[platform] limits viewer logic', () => {
  test('refill is applied and capped at the capacity', () => {
    expect(currentTokens(0, ago(30), now, cfgs.api)).toBe(300);
    expect(currentTokens(100, ago(3600), now, cfgs.api)).toBe(600);
    expect(currentTokens(10, now, now, cfgs.api)).toBe(10);
    expect(currentTokens(10, new Date(now.getTime() + 5000), now, cfgs.api)).toBe(10); // clock skew: never negative
  });

  test('the workspace bucket shows its fill; a drained one reads 0 percent', () => {
    const b = toBucketDTO({ bucket_key: 'api', tokens: 0, updated_at: now }, cfgs, now);
    expect(b).toMatchObject({ kind: 'workspace', label: 'workspace', tokens: 0, capacity: 600, refillPerMinute: 600, fillPercent: 0 });
  });

  test('user and key buckets show only the last six characters of the id', () => {
    const u = toBucketDTO({ bucket_key: 'user:0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b', tokens: 150, updated_at: now }, cfgs, now);
    expect(u).toMatchObject({ kind: 'user', label: 'user …0f1a2b', fillPercent: 50 });
    expect(JSON.stringify(u)).not.toContain('0190a1b2');
    const k = toBucketDTO({ bucket_key: 'apikey:abcdef123456', tokens: 300, updated_at: now }, cfgs, now);
    expect(k).toMatchObject({ kind: 'api_key', label: 'key …123456', capacity: 300, refillPerMinute: 60, fillPercent: 100 });
  });

  test('a route bucket has no capacity here: tokens only, and the caller part of the key is not shown', () => {
    const r = toBucketDTO({ bucket_key: 'route:export:user:0190a1b2', tokens: 2.345, updated_at: now }, cfgs, now);
    expect(r).toEqual({ kind: 'route', label: 'export', tokens: 2.35, capacity: null, refillPerMinute: null, fillPercent: null, updatedAt: now.toISOString() });
  });

  test('inflow, integration and host-verify buckets get a kind and a label that tells two apart; tokens stay as stored', () => {
    const a = toBucketDTO({ bucket_key: 'inflow:11111111-2222-3333-4444-555555aaaaaa', tokens: 1, updated_at: now }, cfgs, now);
    const b = toBucketDTO({ bucket_key: 'inflow:11111111-2222-3333-4444-555555bbbbbb', tokens: 1, updated_at: now }, cfgs, now);
    expect([a.kind, a.label, a.capacity]).toEqual(['inflow', 'connection …aaaaaa', null]);
    expect(b.label).toBe('connection …bbbbbb');
    expect(toBucketDTO({ bucket_key: 'integrations:abcdef123456', tokens: 3, updated_at: now }, cfgs, now)).toMatchObject({ kind: 'integration', label: 'operation …123456', tokens: 3, capacity: null });
    expect(toBucketDTO({ bucket_key: 'host-verify', tokens: 5, updated_at: now }, cfgs, now)).toMatchObject({ kind: 'host_verify', label: 'host verification' });
  });

  test('sort: drained first, route buckets after the ones with a fill, newest first among equals', () => {
    const mk = (label: string, fillPercent: number | null, at: number) => ({ kind: 'route' as const, label, tokens: 0, capacity: null, refillPerMinute: null, fillPercent, updatedAt: ago(at).toISOString() });
    expect(sortBuckets([mk('r', null, 1), mk('a', 80, 1), mk('b', 5, 9), mk('c', 5, 2)]).map((x) => x.label)).toEqual(['c', 'b', 'a', 'r']);
  });
});
