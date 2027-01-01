import type { ColumnType } from '@wb/types';
import { conversion, CONVERSION_PAIRS } from './type-change';

const C = '"c_0123456789abcdef0123456789abcdef"';
const TEXT_LIKES = ['text', 'long_text', 'email', 'url', 'phone'] as const;
const ALL: ColumnType[] = [
  'text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox',
  'single_select', 'multi_select', 'member', 'link', 'file', 'status',
  'auto_number', 'created_at', 'updated_at', 'created_by', 'updated_by',
];

const EXPECTED: Array<[ColumnType, ColumnType]> = [];
for (const a of TEXT_LIKES) for (const b of TEXT_LIKES) if (a !== b) EXPECTED.push([a, b]);
for (const a of TEXT_LIKES) {
  for (const b of ['number', 'currency', 'date', 'datetime', 'checkbox', 'single_select', 'multi_select'] as const) {
    EXPECTED.push([a, b]);
  }
}
EXPECTED.push(['number', 'currency'], ['currency', 'number'], ['date', 'datetime'], ['datetime', 'date']);
for (const a of ['number', 'currency', 'date', 'datetime', 'checkbox', 'single_select', 'multi_select'] as const) {
  for (const b of TEXT_LIKES) EXPECTED.push([a, b]);
}
EXPECTED.push(['single_select', 'multi_select']);
const key = (a: string, b: string) => `${a}->${b}`;
const EXPECTED_KEYS = new Set(EXPECTED.map(([a, b]) => key(a, b)));
const OPTS = { options: ['a', 'b'] };

describe('[tables] type conversion matrix', () => {
  test('text → number accepts "12.5" and rejects "12a"', () => {
    const c = conversion('text', 'number')!;
    expect(c.convertible('"c"')).toContain('~');
    expect(c.convertible('"c"')).toContain("'^-?[0-9]+(\\.[0-9]+)?$'");
    expect(c.using('"c"')).toContain('::numeric');
  });

  test('link, member, file have no conversions', () => {
    for (const t of ['link', 'member', 'file'] as const) expect(conversion(t, 'text')).toBeNull();
  });

  test.each(EXPECTED)('%s → %s is in the matrix and its fragments reference the column', (from, to) => {
    const c = conversion(from, to, OPTS);
    expect(c).not.toBeNull();
    expect(c!.using(C)).toContain(C);
    const conv = c!.convertible(C);
    expect(conv === 'true' || conv.includes(C)).toBe(true);
    if (conv !== 'true') expect(conv).toMatch(/^coalesce\(.*, false\)$/s);
  });

  test('every pair outside the matrix (including same-type pairs) is null', () => {
    let excluded = 0;
    for (const a of ALL) {
      for (const b of ALL) {
        if (EXPECTED_KEYS.has(key(a, b))) continue;
        excluded++;
        expect([a, b, conversion(a, b, OPTS)]).toEqual([a, b, null]);
      }
    }
    expect(excluded).toBe(ALL.length * ALL.length - EXPECTED.length);
  });

  test('the exported pair list is exactly the matrix', () => {
    expect(new Set(CONVERSION_PAIRS.map(([a, b]) => key(a, b)))).toEqual(EXPECTED_KEYS);
  });

  test('unknown types have no conversions', () => {
    expect(conversion('bogus' as ColumnType, 'text')).toBeNull();
    expect(conversion('text', 'bogus' as ColumnType)).toBeNull();
  });

  test('status and system sources have no conversions', () => {
    for (const t of ['status', 'auto_number', 'created_at', 'updated_at', 'created_by', 'updated_by'] as const) {
      expect(conversion(t, 'text')).toBeNull();
      expect(conversion('text', t)).toBeNull();
    }
  });

  test('target formats are re-checked for email, url and phone', () => {
    expect(conversion('text', 'email')!.convertible(C)).toContain("~* '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'");
    expect(conversion('text', 'url')!.convertible(C)).toContain("~* '^https?://'");
    expect(conversion('text', 'phone')!.convertible(C)).toContain("~ '^\\+?[0-9 ()-]{7,20}$'");
    expect(conversion('number', 'phone')!.convertible(C)).toContain(`${C}::text`);
    expect(conversion('email', 'text')!.convertible(C)).toBe('true');
    expect(conversion('url', 'long_text')!.using(C)).toBe(C);
  });

  test('text → date and datetime check castability safely', () => {
    const d = conversion('text', 'date')!;
    expect(d.convertible(C)).toContain("'^\\d{4}-\\d{2}-\\d{2}$'");
    expect(d.convertible(C)).toContain("pg_input_is_valid(btrim(" + C + "), 'date')");
    expect(conversion('text', 'datetime')!.convertible(C)).toContain("'timestamptz')");
  });

  test('currency targets check the numeric(18,2) fit', () => {
    expect(conversion('number', 'currency')!.convertible(C)).toContain("pg_input_is_valid(" + C + "::text, 'numeric(18,2)')");
    expect(conversion('number', 'currency')!.using(C)).toContain('::numeric(18,2)');
    expect(conversion('text', 'currency')!.convertible(C)).toContain("'numeric(18,2)'");
  });

  test('date ↔ datetime use UTC midnight', () => {
    expect(conversion('date', 'datetime')!.using(C)).toBe(`(${C}::timestamp at time zone 'UTC')`);
    expect(conversion('datetime', 'date')!.using(C)).toBe(`((${C} at time zone 'UTC')::date)`);
  });

  test('checkbox and multi_select sources render text', () => {
    expect(conversion('text', 'checkbox')!.convertible(C)).toContain(`lower(btrim(${C})) in ('true', 'false')`);
    expect(conversion('multi_select', 'text')!.using(C)).toBe(`array_to_string(${C}, ', ')`);
    expect(conversion('single_select', 'multi_select', OPTS)!.using(C)).toBe(`array[${C}]::text[]`);
  });

  test('checkbox → text renders via ::text, not a `case when c then … else …` (which would turn a null checkbox into the string \'false\')', () => {
    expect(conversion('checkbox', 'text')!.using(C)).toBe(`${C}::text`);
  });

  test('option values are embedded as quoted literals', () => {
    const opts = { options: ["o'brien", 'back\\slash', 'plain'] };
    for (const to of ['single_select', 'multi_select'] as const) {
      const conv = conversion('text', to, opts)!.convertible(C);
      expect(conv).toContain("'o''brien'");
      expect(conv).toContain("E'back\\\\slash'");
      expect(conv).toContain("'plain'");
    }
    expect(conversion('single_select', 'multi_select', opts)!.convertible(C)).toContain("'o''brien'");
  });

  test('select targets without options convert no non-null value', () => {
    for (const to of ['single_select', 'multi_select'] as const) {
      expect(conversion('text', to)!.convertible(C)).toBe('false');
      expect(conversion('text', to, { options: [] })!.convertible(C)).toBe('false');
    }
    expect(conversion('single_select', 'multi_select')!.convertible(C)).toBe('false');
  });
});
