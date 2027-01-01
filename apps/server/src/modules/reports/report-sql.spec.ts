import { assertSingleStatement, createBuildSql, dropSql, extraIndexColumns, reportObjects, reviewSql, swapSql } from './report-sql';

const WS = '0192f0aa-0000-7000-8000-00000000abcd';
const SCHEMA = 'data_0192f0aa00007000800000000000abcd';
const o = reportObjects(SCHEMA, 'fleet_km');
const SELECT = `select c_1 as "hub", count(*)::bigint as "n" from "${SCHEMA}"."t_1" group by 1`;

describe('[reports] report-sql', () => {
  test('object names follow the spec §7.1 and stay within 63 characters', () => {
    expect(o.names).toMatchObject({ mv: 'r_fleet_km', view: 'r_fleet_km__v', u: 'r_fleet_km__u', nu: 'r_fleet_km__nu', next: 'r_fleet_km__n' });
    expect(o.names.i).toEqual(['r_fleet_km__i1', 'r_fleet_km__i2', 'r_fleet_km__i3']);
    expect(o.names.ni).toEqual(['r_fleet_km__ni1', 'r_fleet_km__ni2', 'r_fleet_km__ni3']);
    expect(reportObjects(SCHEMA, `a${'b'.repeat(39)}`).names.ni[2].length).toBeLessThanOrEqual(63);
  });

  test('[security] a key or schema that is not an identifier is refused', () => {
    for (const key of ['Bad', 'a"b', 'a b', 'a__b', 'x', '', 'a;drop']) expect(() => reportObjects(SCHEMA, key)).toThrow();
    for (const schema of ['data"x', 'Data', '', 'a;b', 'a'.repeat(64)]) expect(() => reportObjects(schema, 'fleet_km')).toThrow();
  });

  test('build DDL: drop leftover, no data, nulls not distinct unique index, extra indexes on the later dimensions', () => {
    expect(createBuildSql(o, SELECT, ['hub', 'city', 'day', 'x1', 'x2'])).toEqual([
      `drop materialized view if exists "${SCHEMA}"."r_fleet_km__n"`,
      `create materialized view "${SCHEMA}"."r_fleet_km__n" as ${SELECT} with no data`,
      `create unique index "r_fleet_km__nu" on "${SCHEMA}"."r_fleet_km__n" ("hub", "city", "day", "x1", "x2") nulls not distinct`,
      `create index "r_fleet_km__ni1" on "${SCHEMA}"."r_fleet_km__n" ("city")`,
      `create index "r_fleet_km__ni2" on "${SCHEMA}"."r_fleet_km__n" ("day")`,
      `create index "r_fleet_km__ni3" on "${SCHEMA}"."r_fleet_km__n" ("x1")`,
    ]);
    expect(extraIndexColumns(['only'])).toEqual([]);
    expect(createBuildSql(o, SELECT, [])).toHaveLength(2); // no dimensions: no unique index
  });

  test('swap DDL: drop old, rename, wrapper view with an initplan membership filter, grants only on the view', () => {
    const s = swapSql(o, WS, ['hub', 'city']);
    expect(s[0]).toBe(`drop view if exists "${SCHEMA}"."r_fleet_km__v"`);
    expect(s[1]).toBe(`drop materialized view if exists "${SCHEMA}"."r_fleet_km"`);
    expect(s).toContain(`alter materialized view "${SCHEMA}"."r_fleet_km__n" rename to "r_fleet_km"`);
    expect(s).toContain(`alter index "${SCHEMA}"."r_fleet_km__nu" rename to "r_fleet_km__u"`);
    expect(s).toContain(`alter index "${SCHEMA}"."r_fleet_km__ni1" rename to "r_fleet_km__i1"`);
    expect(s).toContain(`create view "${SCHEMA}"."r_fleet_km__v" as select * from "${SCHEMA}"."r_fleet_km" where (select private.is_member('${WS}'::uuid))`);
    expect(s.slice(-4, -1)).toEqual([
      `revoke all on "${SCHEMA}"."r_fleet_km" from public, wb_app`,
      `revoke all on "${SCHEMA}"."r_fleet_km__v" from public, wb_app`,
      `grant select on "${SCHEMA}"."r_fleet_km__v" to wb_app`,
    ]);
    // the workspace's own role (X2) ends up with the view only, when the role exists
    const role = `wb_ws_${WS.replaceAll('-', '')}`;
    expect(s[s.length - 1]).toContain(`rolname = '${role}'`);
    expect(s[s.length - 1]).toContain(`revoke all on "${SCHEMA}"."r_fleet_km" from ${role}`);
    expect(s[s.length - 1]).toContain(`grant select on "${SCHEMA}"."r_fleet_km__v" to ${role}`);
  });

  test('[security] the wrapper view literal is a validated uuid', () => {
    for (const bad of [`${WS}'; drop table x; --`, "x'::uuid) or true --", '', 'not-a-uuid', `${WS} `]) expect(() => swapSql(o, bad, ['hub'])).toThrow();
  });

  test('[security] a column name that is not an identifier is refused in the DDL', () => {
    expect(() => createBuildSql(o, SELECT, ['hub"; drop'])).toThrow();
    expect(() => swapSql(o, WS, ['a', 'b"c'])).toThrow();
  });

  test('[security] the SELECT must be one statement; a ; inside a literal or identifier is data', () => {
    expect(assertSingleStatement(`select 'a;b' as "x;y"`)).toBeTruthy();
    expect(assertSingleStatement(`select 'it''s;fine'`)).toBeTruthy();
    for (const bad of ['select 1; drop table x', "select 'a'; select 1", 'select 1;', `select 'open`, 'drop table x', 'delete from t']) expect(() => assertSingleStatement(bad)).toThrow();
    expect(() => createBuildSql(o, 'select 1; drop table x', ['a'])).toThrow();
  });

  test('[security] comments, E-strings, unicode-escape strings, dollar quoting and backslashes outside literals are refused', () => {
    expect(assertSingleStatement(`select '-- not a comment', '/* nor this */', '$$', '\\' as "x"`)).toBeTruthy();
    expect(assertSingleStatement(`select "e" , name'x' from t`.replace("name'x'", "'x'"))).toBeTruthy();
    for (const bad of ['select 1 -- x', 'select 1 /* x */', "select E'\\x41'", "select e'a'", "select 1, U&'\\0041'", 'select $$a$$', 'select $1', 'select 1 \\ 2'])
      expect(() => assertSingleStatement(bad)).toThrow();
  });

  test('delete drops the view, the matview and the build-time copy; review text has the SELECT and every DDL statement', () => {
    expect(dropSql(o)).toEqual([
      `drop view if exists "${SCHEMA}"."r_fleet_km__v"`,
      `drop materialized view if exists "${SCHEMA}"."r_fleet_km"`,
      `drop materialized view if exists "${SCHEMA}"."r_fleet_km__n"`,
    ]);
    const text = reviewSql(o, WS, SELECT, ['hub']);
    expect(text).toContain(SELECT);
    expect(text).toContain('refresh materialized view');
    expect(text).toContain('nulls not distinct');
    expect(text).toContain('grant select on');
  });
});
