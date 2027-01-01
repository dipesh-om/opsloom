import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COLUMN_TYPES } from './column-types/registry.ts';
import { LocationValueSchema, locationMapUrl, locationSummary, validateLocation } from './location.ts';

const fix = { lat: 12.9715987, lng: 77.5945627, accuracy: 14.64, captured_at: '2026-10-12T05:30:00+05:30' };
const col = (required = false) => ({ id: 'c', key: 'where', type: 'location', required }) as never;

describe('[types] location column', () => {
  it('accepts a fix, rounds it and stores the time in UTC', () => {
    const r = validateLocation(fix, false);
    assert.deepEqual(r, { ok: true, value: { lat: 12.9715987, lng: 77.5945627, accuracy: 14.6, captured_at: '2026-10-12T00:00:00.000Z' } });
    assert.equal(LocationValueSchema.safeParse((r as { value: unknown }).value).success, true);
  });
  it('a hand-typed position has no accuracy', () => {
    assert.deepEqual(validateLocation({ lat: 1, lng: 2, captured_at: '2026-10-12T00:00:00Z' }, false), { ok: true, value: { lat: 1, lng: 2, accuracy: null, captured_at: '2026-10-12T00:00:00.000Z' } });
    assert.equal(locationSummary({ lat: 1, lng: 2, accuracy: null, captured_at: 'x' }), '1.000000, 2.000000 (entered by hand)');
  });
  it('rejects out-of-range, non-numeric, unknown and malformed values', () => {
    const bad = (v: unknown) => validateLocation(v, false).ok;
    assert.equal(bad({ ...fix, lat: 90.0001 }), false);
    assert.equal(bad({ ...fix, lat: -91 }), false);
    assert.equal(bad({ ...fix, lng: 180.5 }), false);
    assert.equal(bad({ ...fix, lat: '12.9' }), false);
    assert.equal(bad({ ...fix, lat: Number.NaN }), false);
    assert.equal(bad({ ...fix, accuracy: -1 }), false);
    assert.equal(bad({ ...fix, accuracy: 1e9 }), false);
    assert.equal(bad({ ...fix, captured_at: 'yesterday' }), false);
    assert.equal(bad({ ...fix, captured_at: '2026-13-45T00:00:00Z' }), false);
    assert.equal(bad({ ...fix, extra: 1 }), false);
    assert.equal(bad('12.9,77.5'), false);
    assert.equal(bad([1, 2]), false);
  });
  it('empty is null unless required', () => {
    assert.deepEqual(validateLocation(null, false), { ok: true, value: null });
    assert.deepEqual(validateLocation('', false), { ok: true, value: null });
    assert.deepEqual(validateLocation(undefined, true), { ok: false, message: 'Required' });
  });
  it('the registered descriptor validates, formats and exports the summary, and is not importable from CSV', () => {
    const d = COLUMN_TYPES.get('location');
    assert.equal(d.kind, 'user');
    assert.equal(d.storage.pgType, 'jsonb');
    assert.deepEqual(d.filterOps, ['is_empty', 'is_not_empty']);
    const r = d.validate(col(), fix);
    assert.equal(r.ok, true);
    assert.equal(d.format(col(), (r as unknown as { value: never }).value), '12.971599, 77.594563 (±15 m)');
    assert.equal(d.csv.encode(col(), null), '');
    assert.equal(d.csv.decode(col(), '1,2'), undefined);
    assert.deepEqual(d.validate(col(true), null), { ok: false, message: 'Required' });
  });
  it('the map link carries the coordinates only', () => {
    assert.equal(locationMapUrl({ lat: 1.5, lng: -2.5, accuracy: null, captured_at: 'x' }), 'https://www.openstreetmap.org/?mlat=1.5&mlon=-2.5#map=17/1.5/-2.5');
  });
  it('[security] captured_at must be a real time and not in the future', () => {
    const now = new Date('2026-10-12T00:00:00Z');
    const at = (t: string) => validateLocation({ ...fix, captured_at: t }, false, now);
    assert.equal(at('2026-10-12T00:04:00Z').ok, true, 'within 5 minutes of skew');
    assert.deepEqual(at('2026-10-12T00:06:00Z'), { ok: false, message: 'Capture time cannot be in the future' });
    assert.equal(at('9999-12-31T00:00:00Z').ok, false);
    assert.deepEqual(at('2026-02-30T00:00:00Z'), { ok: false, message: 'Invalid capture time' });
    assert.equal(at('2025-13-01T00:00:00Z').ok, false);
    assert.equal(at('2025-04-31T00:00:00Z').ok, false);
    assert.equal(at('2025-01-01T25:00:00Z').ok, false);
    assert.equal(at('2024-02-29T00:00:00Z').ok, true, 'leap day');
    assert.equal(at('2025-02-29T00:00:00Z').ok, false);
  });
  it('[security] refuses an accuracy over the limit and a __proto__ key', () => {
    assert.equal(validateLocation({ ...fix, accuracy: 100_000.1 }, false).ok, false);
    assert.equal(validateLocation({ ...fix, accuracy: -1 }, false).ok, false);
    assert.equal(validateLocation(JSON.parse('{"lat":1,"lng":2,"captured_at":"2026-10-12T00:00:00Z","__proto__":{"x":1}}'), false).ok, false);
  });
});
