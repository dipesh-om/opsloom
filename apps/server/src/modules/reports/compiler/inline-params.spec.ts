import { assertSingleStatement, inlineParams, scanSql } from './inline-params';

const codeOf = (sql: string): string =>
  scanSql(sql)
    .filter((s) => s.code)
    .map((s) => s.text)
    .join('');

describe('[reports] inlineParams', () => {
  test('[reports] inlineParams keeps $1 inside literals', () => {
    expect(inlineParams({ sql: `select '$1', "$1", $1`, parameters: ['x'] }, [''])).toBe(`select '$1', "$1", 'x'`);
    expect(inlineParams({ sql: `select E'a\\'$1' , $1`, parameters: [7] }, ['::int'])).toBe(`select E'a\\'$1' , '7'::int`);
    expect(inlineParams({ sql: `select 'it''s $1', $1`, parameters: ['y'] }, [''])).toBe(`select 'it''s $1', 'y'`);
    expect(inlineParams({ sql: `select "a""$1", $1`, parameters: ['y'] }, [''])).toBe(`select "a""$1", 'y'`);
  });

  test('typed casts per placeholder', () => {
    expect(inlineParams({ sql: 'a >= $1 and b = $2', parameters: ['42.50', '2026-10-01'] }, ['::numeric', '::date'])).toBe(
      `a >= '42.50'::numeric and b = '2026-10-01'::date`,
    );
  });

  test('$10 is not $1', () => {
    const parameters = Array.from({ length: 10 }, (_, i) => `v${i + 1}`);
    const sql = `select ${parameters.map((_, i) => `$${i + 1}`).join(', ')}`;
    expect(
      inlineParams(
        { sql, parameters },
        parameters.map(() => ''),
      ),
    ).toBe(`select ${parameters.map((v) => `'${v}'`).join(', ')}`);
    expect(() => inlineParams({ sql: 'select $10', parameters: ['a'] }, [''])).toThrow();
  });

  test('text[] value becomes ARRAY[...]::text[]', () => {
    expect(inlineParams({ sql: 'k = any($1)', parameters: [["a'b", 'c\\d']] }, ['::text[]'])).toBe(`k = any(ARRAY['a''b', E'c\\\\d']::text[])`);
    expect(inlineParams({ sql: 'k = any($1)', parameters: [[]] }, [''])).toBe('k = any(ARRAY[]::text[])');
  });

  test('count mismatch throws in both directions', () => {
    expect(() => inlineParams({ sql: 'select $1, $2', parameters: ['a'] }, [''])).toThrow(/placeholder/);
    expect(() => inlineParams({ sql: 'select $1', parameters: ['a', 'b'] }, ['', ''])).toThrow(/placeholder/);
    // a $1 inside a literal is not a placeholder
    expect(() => inlineParams({ sql: `select '$1'`, parameters: ['a'] }, [''])).toThrow(/placeholder/);
  });

  test('NUL is refused', () => {
    expect(() => inlineParams({ sql: 'select $1', parameters: ['a\u0000b'] }, [''])).toThrow(/NUL/);
  });

  const nasty = ["'", '\\', '$1', "E'", '--', ';', '‘x’ “y”', "'; drop table t; --", "\\'$1;--", "''", '$10', '"'];
  test.each(nasty)('value %j round-trips as one literal with no stray placeholders or statements', (v) => {
    const out = inlineParams({ sql: 'select $1 as a, $2 as b', parameters: [v, v] }, ['', '::text']);
    const lit = v.includes('\\') ? `E'${v.replace(/'/g, "''").replace(/\\/g, '\\\\')}'` : `'${v.replace(/'/g, "''")}'`;
    expect(out).toBe(`select ${lit} as a, ${lit}::text as b`);
    expect(codeOf(out)).toBe('select  as a, ::text as b');
    expect(() => assertSingleStatement(out)).not.toThrow();
  });
});

describe('[reports] assertSingleStatement', () => {
  test('allows semicolons inside literals and identifiers', () => {
    expect(() => assertSingleStatement(`select ';', "a;b", E'\\';'`)).not.toThrow();
  });
  test('refuses a semicolon outside literals, including a single trailing one', () => {
    expect(() => assertSingleStatement('select 1; select 2')).toThrow(/single statement/);
    expect(() => assertSingleStatement('select 1;')).toThrow(/single statement/);
  });
});

describe('[reports] inlineParams value kinds and casts', () => {
  const one = (v: unknown, cast = ''): string => inlineParams({ sql: 'select $1', parameters: [v] }, [cast]);

  test('number, bigint, boolean, Date, null', () => {
    expect(one(42.5, '::numeric')).toBe(`select '42.5'::numeric`);
    expect(one(10n, '::bigint')).toBe(`select '10'::bigint`);
    expect(one(true, '::boolean')).toBe(`select 'true'::boolean`);
    expect(one(new Date('2026-10-01T18:30:00Z'), '::timestamptz')).toBe(`select '2026-10-01T18:30:00.000Z'::timestamptz`);
    expect(one(null, '::numeric')).toBe('select NULL::numeric');
    expect(one(undefined)).toBe('select NULL');
  });

  test('refuses other value kinds', () => {
    for (const v of [NaN, Infinity, {}, Symbol('x'), () => 1, new Date('x')]) expect(() => one(v)).toThrow(/unsupported/);
    expect(() => one([1])).toThrow(/unsupported/);
    expect(() => one(['a', null])).toThrow(/unsupported/);
  });

  test('casts are validated and must match the parameter count', () => {
    expect(one('x', '::double precision')).toBe(`select 'x'::double precision`);
    expect(one('x', '::text[]')).toBe(`select 'x'::text[]`);
    for (const bad of ['numeric', '::Numeric', '::int; drop', "::int'", '::1x', ' ::int', '::int)']) expect(() => one('x', bad)).toThrow(/cast/);
    expect(() => inlineParams({ sql: 'select $1', parameters: ['a'] }, [])).toThrow(/casts/);
    expect(() => inlineParams({ sql: 'select $1', parameters: ['a'] }, ['', ''])).toThrow(/casts/);
  });

  test('placeholders must be exactly 1..n, each once', () => {
    expect(() => inlineParams({ sql: 'select $2', parameters: ['a'] }, [''])).toThrow(/placeholder/);
    expect(() => inlineParams({ sql: 'select $1, $1', parameters: ['a', 'b'] }, ['', ''])).toThrow(/placeholder/);
    expect(() => inlineParams({ sql: 'select $2, $3', parameters: ['a', 'b'] }, ['', ''])).toThrow(/placeholder/);
    expect(inlineParams({ sql: 'select $2, $1', parameters: ['a', 'b'] }, ['', ''])).toBe(`select 'b', 'a'`);
  });
});

describe('[reports] scanSql refuses ambiguous code', () => {
  test.each([
    'select a$1',
    'select _$1',
    'select $1$',
    "select $1'x'",
    'select $1"x"',
    'select $1a',
    'select $$x$$',
    'select $tag$x$tag$',
    'select $',
    'select 1 -- c',
    'select /* c */ 1',
  ])('refuses %j', (sql) => expect(() => scanSql(sql)).toThrow(/unsupported SQL/));
  test('the same constructs inside literals are fine', () => {
    expect(() => scanSql(`select '$$ -- /* $x', "$$ --"`)).not.toThrow();
  });
});
