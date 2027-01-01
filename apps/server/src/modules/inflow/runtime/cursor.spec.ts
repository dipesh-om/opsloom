import { cursorReadPath, maxCursor } from './cursor';

describe('[inflow] cursor comparison', () => {
  test('numeric, date and string ordering', () => {
    expect(maxCursor('9', 10)).toBe('10');
    expect(maxCursor('2026-01-02T00:00:00Z', '2026-01-10T00:00:00Z')).toBe('2026-01-10T00:00:00Z');
    expect(maxCursor(null, 'b')).toBe('b');
    expect(maxCursor('b', null)).toBe('b');
  });

  test('numbers compare numerically, not as strings', () => {
    expect(maxCursor('10', 9)).toBe('10');
    expect(maxCursor('10', '9')).toBe('10');
    expect(maxCursor('-5', '-10')).toBe('-5');
    expect(maxCursor('1.5', 1.25)).toBe('1.5');
    expect(maxCursor('1e3', '999')).toBe('1e3');
    // integers beyond 2^53 still order exactly
    expect(maxCursor('9007199254740993', '9007199254740992')).toBe('9007199254740993');
    expect(maxCursor('9007199254740992', '9007199254740993')).toBe('9007199254740993');
  });

  test('dates compare by instant, across offsets and precisions', () => {
    expect(maxCursor('2026-01-10T00:00:00Z', '2026-01-02T00:00:00Z')).toBe('2026-01-10T00:00:00Z');
    // 01:00+02:00 is 23:00Z the day before; 00:30Z is later
    expect(maxCursor('2026-01-02T01:00:00+02:00', '2026-01-02T00:30:00Z')).toBe('2026-01-02T00:30:00Z');
    expect(maxCursor('2026-01-02', '2026-01-02T00:00:01Z')).toBe('2026-01-02T00:00:01Z');
    expect(maxCursor('2026-01-02T00:00:00.5Z', '2026-01-02T00:00:00.25Z')).toBe('2026-01-02T00:00:00.5Z');
    // Date keeps milliseconds only; microseconds still order
    expect(maxCursor('2026-01-02T00:00:00.123456Z', '2026-01-02T00:00:00.123457Z')).toBe('2026-01-02T00:00:00.123457Z');
    expect(maxCursor('2026-01-02T00:00:00.123457Z', '2026-01-02T00:00:00.123456+00:00')).toBe('2026-01-02T00:00:00.123457Z');
    expect(maxCursor('2026-01-02T00:00:00.1234Z', '2026-01-02T00:00:00.12340Z')).toBe('2026-01-02T00:00:00.1234Z');
    expect(maxCursor(null, new Date('2026-03-01T00:00:00Z'))).toBe('2026-03-01T00:00:00.000Z');
  });

  test('mixed kinds and non-dates fall back to string order', () => {
    expect(maxCursor('b', 'a')).toBe('b');
    expect(maxCursor('a', 'b')).toBe('b');
    // a number vs a date: neither both-numeric nor both-date, so strings
    expect(maxCursor('2026-01-02', '99')).toBe('99');
    // "9" would parse as a date in V8's lenient parser; it must stay numeric/string, not date
    expect(maxCursor('abc', '9')).toBe('abc');
    expect(maxCursor('2026-13-45', '2026-02-01')).toBe('2026-13-45'); // invalid date → string order
  });

  test('ties keep the current cursor', () => {
    expect(maxCursor('10', 10)).toBe('10');
    expect(maxCursor('10.0', 10)).toBe('10.0');
    expect(maxCursor('2026-01-02T00:00:00Z', '2026-01-02T00:00:00.000Z')).toBe('2026-01-02T00:00:00Z');
  });

  test('unusable values never move or erase the cursor', () => {
    for (const bad of [undefined, NaN, Infinity, -Infinity, '', {}, [], true, new Date('nope')]) {
      expect(maxCursor('5', bad)).toBe('5');
      expect(maxCursor(null, bad)).toBeNull();
    }
  });

  test('bigint values are accepted', () => {
    expect(maxCursor('9007199254740993', 9007199254740995n)).toBe('9007199254740995');
  });
});

describe('[inflow] cursorReadPath', () => {
  test('a bare field name is a top-level path; a $ path is kept; other text is one quoted key', () => {
    expect(cursorReadPath('updated_at')).toBe('$.updated_at');
    expect(cursorReadPath('$.meta.updated')).toBe('$.meta.updated');
    expect(cursorReadPath('updated at')).toBe('$["updated at"]');
    expect(cursorReadPath('1st')).toBe('$["1st"]');
  });
});
