import { eventPayloadValue, FanOutConfigSchema, fanOutKey, hasEventIdToken, hasPeriodToken, periodParts, referencedRowColumns } from './fan-out';

describe('[engine] fan-out helpers', () => {
  test('periodParts: date, ISO week and month in IST', () => {
    // 2026-10-11T19:00Z is Mon 2026-10-12 00:30 IST
    expect(periodParts('2026-10-11T19:00:00Z')).toEqual({ date: '2026-10-12', week: '2026-W42', month: '2026-10' });
  });

  test('fanOutKey renders row, rowId and the period; same period gives the same key', () => {
    const cfg = FanOutConfigSchema.parse({ tableId: '0190a5f2-0000-7000-8000-000000000001', keyTemplate: 'settle:{{rowId}}:{{week}}' });
    const a = fanOutKey(cfg, 'inv1', { rowId: 'r1', row: {}, scheduledFor: '2026-10-12T01:00:00Z' });
    const b = fanOutKey(cfg, 'inv1', { rowId: 'r1', row: {}, scheduledFor: '2026-10-14T09:00:00Z' });
    const c = fanOutKey(cfg, 'inv1', { rowId: 'r1', row: {}, scheduledFor: '2026-10-19T09:00:00Z' });
    expect(a).toBe('fanout:inv1:settle:r1:2026-W42');
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  test('config refuses a key template that names no row', () => {
    expect(FanOutConfigSchema.safeParse({ tableId: '0190a5f2-0000-7000-8000-000000000001', keyTemplate: 'settle:{{week}}' }).success).toBe(false);
  });

  test('a column-only key template is refused (not unique per row)', () => {
    expect(FanOutConfigSchema.safeParse({ tableId: '0190a5f2-0000-7000-8000-000000000001', keyTemplate: 'settle:{{row.code}}' }).success).toBe(false);
  });

  test('referencedRowColumns finds the named columns and flags a whole-row copy', () => {
    expect([...referencedRowColumns([{ a: '$.payload.row.code', b: 'x {{payload.row.city}}' }, 'k:{{row.zone}}'])].sort()).toEqual(['city', 'code', 'zone']);
    expect(referencedRowColumns([{ a: '$.payload.row' }])).toBe('all');
    expect(referencedRowColumns([{ a: '$.payload.rowId' }])).toEqual([]);
    expect(referencedRowColumns([{ a: 'see row.notes', b: 'x-row.foo', c: '{{payload.row}}' }])).toBe('all');
    expect(referencedRowColumns([{ a: 'see row.notes', b: 'x-row.foo' }])).toEqual([]);
  });

  test('chunk size is bounded', () => {
    const base = { tableId: '0190a5f2-0000-7000-8000-000000000001', keyTemplate: '{{rowId}}' };
    expect(FanOutConfigSchema.parse(base).chunkSize).toBe(200);
    expect(FanOutConfigSchema.safeParse({ ...base, chunkSize: 501 }).success).toBe(false);
  });

  test('an event key holds the event id: the same event gives the same key, a new event a new one', () => {
    const cfg = FanOutConfigSchema.parse({ tableId: '0190a5f2-0000-7000-8000-000000000001', keyTemplate: 'n:{{rowId}}:{{eventId}}' });
    const k = (eventId: string, scheduledFor = '2026-10-12T01:00:00Z') => fanOutKey(cfg, 'inv1', { rowId: 'r1', row: {}, scheduledFor, eventId });
    expect(k('e1')).toBe('fanout:inv1:n:r1:e1');
    expect(k('e1', '2026-11-30T00:00:00Z')).toBe(k('e1'));
    expect(k('e2')).not.toBe(k('e1'));
  });

  test('template tokens and event payload paths', () => {
    expect(hasEventIdToken('a:{{ eventId }}')).toBe(true);
    expect(hasEventIdToken('a:{{rowId}}')).toBe(false);
    expect(hasPeriodToken('a:{{week}}')).toBe(true);
    expect(hasPeriodToken('a:{{eventId}}')).toBe(false);
    expect(eventPayloadValue({ row: { hub: 'n' }, hubId: 'x' }, 'row.hub')).toBe('n');
    expect(eventPayloadValue({ hubId: 'x' }, 'row.hub')).toBeUndefined();
    expect(eventPayloadValue({ hubId: ['x'] }, 'hubId.0')).toBeUndefined();
  });

  test('fromEvent.filterRowsBy takes a column and a payload path only', () => {
    const base = { tableId: '0190a5f2-0000-7000-8000-000000000001', keyTemplate: '{{rowId}}:{{eventId}}' };
    expect(FanOutConfigSchema.safeParse({ ...base, fromEvent: { filterRowsBy: { hub: 'hubId', zone: 'row.zone' } } }).success).toBe(true);
    expect(FanOutConfigSchema.safeParse({ ...base, fromEvent: { filterRowsBy: { hub: 'a b' } } }).success).toBe(false);
    expect(FanOutConfigSchema.safeParse({ ...base, fromEvent: { other: 1 } }).success).toBe(false);
  });
});
