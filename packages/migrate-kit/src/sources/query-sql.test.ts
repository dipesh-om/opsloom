import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { defineStep } from '../step.ts';
import { openSource, SourceError, SourceRefused, type Driver, type Row, type SourceKind } from './source.ts';
import { checkStepSql, STEP_SQL_FUNCTIONS, StepSqlRefused, type StepSqlCode } from './step-sql.ts';

// `query.sql`: a step reads a join or a group by as a derived table, with the same keyset paging. All data is fictional.

const JOIN_SQL = `SELECT h.id AS id, h.name AS name, count(c.id) AS cars, max(c.changed_at) AS updated_at FROM hub h LEFT JOIN car c ON c.hub_id = h.id WHERE h.name <> 'a;b -- not a comment' GROUP BY h.id, h.name`;
const COLUMNS = ['id', 'name', 'cars', 'updated_at'];
const hubs = (): Row[] => Array.from({ length: 7 }, (_, i) => ({ id: i + 1, name: `Hub ${i + 1}`, cars: i, updated_at: `2026-01-0${1 + (i % 2)}T00:00:00Z` })); // two change times: many ties

/** A fake driver that answers the guard, then serves the data of a derived-table read by keyset and records every statement. */
function fakeDriver(dialect: SourceKind, data: Row[], over: { fail?: Error; writable?: boolean; nullId?: boolean; dupId?: boolean; txOff?: boolean } = {}) {
  const log: { sql: string; params: unknown[] }[] = [];
  let inTx = false;
  const driver: Driver = {
    async query(sql, params = []) {
      log.push({ sql, params });
      if (/^\s*select @@session/i.test(sql)) return [{ ro: 1 }];
      if (/^\s*show transaction_read_only/i.test(sql)) return [{ transaction_read_only: inTx && over.txOff ? 'off' : 'on' }];
      if (/^\s*set\s/i.test(sql)) return [];
      if (/^\s*show\s+grants/i.test(sql)) return [{ g: over.writable ? "GRANT ALL PRIVILEGES ON `legacy`.* TO 'u'@'%'" : "GRANT SELECT ON `legacy`.* TO 'u'@'%'" }];
      if (/has_table_privilege/i.test(sql)) return over.writable ? [{ t: 'public.hub' }] : [];
      if (/^\s*(begin|rollback)\b/i.test(sql)) {
        inTx = /^\s*begin/i.test(sql);
        return [];
      }
      if (/having count/i.test(sql)) return over.dupId ? [{ x: 1 }] : [];
      if (/where "?`?id"?`? is null/i.test(sql)) return over.nullId ? [{ x: 1 }] : [];
      if (/\bis null\b/i.test(sql)) return [];
      if (over.fail) throw over.fail;
      const limit = Number(/limit\s+(\d+)/i.exec(sql)?.[1]);
      const byTime = /order by \S*updated_at/i.test(sql);
      let rows = [...data].sort((a, b) => (byTime ? String(a.updated_at).localeCompare(String(b.updated_at)) : 0) || Number(a.id) - Number(b.id));
      const p = [...params];
      if (/updated_at\W* >= /i.test(sql)) {
        const since = String(p.shift());
        rows = rows.filter((r) => String(r.updated_at) >= since);
      }
      if (p.length === 1) {
        // the id-only keyset, read from the text like a database would: `>=` would serve the last row again
        const op = /[`"]id[`"] (>=?) /.exec(sql)?.[1];
        rows = rows.filter((r) => (op === '>=' ? Number(r.id) >= Number(p[0]) : Number(r.id) > Number(p[0])));
      }
      if (p.length === 2) rows = rows.filter((r) => String(r.updated_at) > String(p[0]) || (String(r.updated_at) === String(p[0]) && Number(r.id) > Number(p[1])));
      if (p.length === 3) rows = rows.filter((r) => String(r.updated_at) > String(p[0]) || (String(r.updated_at) === String(p[1]) && Number(r.id) > Number(p[2])));
      return rows.slice(0, limit);
    },
    async close() {},
  };
  const reads = () => log.filter((l) => /\bfrom\s+\(/i.test(l.sql) && /order by/i.test(l.sql)); // the data reads, not the null probe
  void dialect;
  return { driver, log, reads };
}
const collect = async (it: AsyncIterable<Row[]>): Promise<Row[][]> => {
  const out: Row[][] = [];
  for await (const b of it) out.push(b);
  return out;
};
const query = { sql: JOIN_SQL, columns: COLUMNS, id: 'id', updatedAt: 'updated_at' };

describe('[platform] migrate-kit step sql check', () => {
  test('one select or with statement is accepted, quoted text is not read as sql, and the statement comes back trimmed', () => {
    assert.equal(checkStepSql(`  ${JOIN_SQL}\n`), JOIN_SQL);
    checkStepSql(`WITH x AS (SELECT id FROM hub) SELECT "update" , 'delete; drop' FROM x`);
    checkStepSql('SELECT `into` FROM hub');
    checkStepSql(`SELECT 'it''s' AS t`);
    checkStepSql('SELECT "share", `share`, market_share FROM hub'); // a column named share, quoted, and a longer name
  });

  test('a quoted column named like a function, a quoted keyword, a cast, number literals and quoted text with digits are accepted', () => {
    checkStepSql('SELECT "pg_sleeper" AS id, `pg_sleeper`, (s.d)."unnested", "share", `share` FROM s');
    checkStepSql('SELECT x::numeric AS id, y::numeric(10, 2) AS n FROM t');
    checkStepSql("SELECT 1 AS id, 1e5 AS a, 0x1F AS b, 10.5 AS c, 1.5e3 AS d, 2e-3 AS e, 0.5 AS f, .5 AS g, 10 AS h, '1' AS i, '9lower @a := é' AS j FROM t WHERE (a>1)AND(b<2)");
    checkStepSql('SELECT "caf\u00e9" AS id, `n\u00famero` FROM t');
  });

  test('a quoted cte name with a column list is accepted, and a quoted string before a parenthesis is not a function', () => {
    checkStepSql('WITH "x" (a, b) AS (SELECT 1, 2) SELECT a AS id, b FROM "x"');
    checkStepSql('WITH `x` (a, b) AS (SELECT 1, 2) SELECT a AS id, b FROM `x`');
    checkStepSql(`SELECT id FROM hub WHERE name IN ('pg_sleep' , 'x') AND code = 'sleep' AND (1 = 1)`);
    checkStepSql(`SELECT 'set_config' AS t, "share" FROM hub WHERE id IN (SELECT id FROM car)`);
    checkStepSql(`SELECT 'pg_sleep' (1)`); // a string, not a name: never a call (the database refuses this text by itself)
  });

  // The shapes a real migration writes (fictional names): MySQL regexps with backslash escapes, a charset cast, the REPLACE and TRUNCATE
  // functions, joins, a group by and a CTE. In the TypeScript source a regexp backslash is doubled once more, so String.raw keeps it readable.
  const realShapes: [string, string][] = [
    ['a repeated-digit regexp with a backreference', String.raw`SELECT m.id FROM member m WHERE m.phone REGEXP '^[6-9][0-9]{9}$' AND m.phone NOT REGEXP '^([0-9])\\1{9}$'`],
    ['a word-boundary regexp', String.raw`SELECT id FROM hub WHERE name REGEXP '\\b(test|demo)\\b'`],
    ['an escaped backslash pair at the end of a string', String.raw`SELECT 'a\\' AS t`],
    ['an escape before another character inside a string', String.raw`SELECT id FROM hub WHERE name REGEXP '\\.|\\-' AND note <> 'x\y'`],
    ['a charset cast with a collation', 'SELECT CAST(m.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin AS id FROM member m'],
    ['a column declared with a character set', 'SELECT CONVERT(m.name USING utf8mb4) AS name, CAST(m.code AS CHAR(10) CHARACTER SET latin1) AS code FROM member m'],
    ['the replace and truncate functions', "SELECT REPLACE(c.reg, ' ', '') AS reg, REGEXP_REPLACE(c.reg, '[ -]', '') AS r2, CAST(TRUNCATE(c.km, 0) AS SIGNED) AS km, REPLACE (c.reg, '-', '') AS r3 FROM car c"],
    [
      'a cte, a join, a group by and a test-data filter',
      String.raw`WITH h AS (SELECT id, name FROM hub WHERE NOT COALESCE((name REGEXP 'test|demo') OR (code REGEXP '^([0-9])\\1+$'), 0)) SELECT h.id AS id, h.name AS name, count(c.id) AS cars, max(c.changed_at) AS updated_at FROM h LEFT JOIN car c ON c.hub_id = h.id GROUP BY h.id, h.name`,
    ],
    // an optional part of a regexp is written {0,1}, never ? (see the refused table)
    ['an optional regexp part written as {0,1}', "SELECT id FROM hub WHERE name REGEXP 'a{0,1}' OR name REGEXP 'test(ing){0,1}'"],
    [
      'a case with a regexp whose optional part is {0,1}',
      String.raw`SELECT h.id AS id, CASE WHEN h.name REGEXP '^(test|demo)[ -]{0,1}[0-9]*$' THEN 'test' WHEN h.code REGEXP '^([0-9])\\1+$' THEN 'junk' ELSE 'real' END AS kind, h.updated_at AS updated_at FROM hub h`,
    ],
  ];
  for (const [name, sql] of realShapes) {
    test(`accepts ${name}`, () => {
      assert.equal(checkStepSql(sql), sql);
    });
  }

  test('every listed function is accepted bare, in upper case and quoted, and never schema-qualified', () => {
    assert.ok(STEP_SQL_FUNCTIONS.size > 40);
    for (const f of STEP_SQL_FUNCTIONS) {
      checkStepSql(`SELECT ${f}(x) AS id FROM t`);
      checkStepSql(`SELECT ${f.toUpperCase()} (x) AS id FROM t`);
      // a quoted REPLACE or TRUNCATE stays refused as a forbidden word (the exception is for the bare function only)
      if (f !== 'replace' && f !== 'truncate') checkStepSql(`SELECT "${f}"(x) AS id, \`${f.toUpperCase()}\`(x) FROM t`);
      for (const q of [`s.${f}(x)`, `s."${f}"(x)`, `s . ${f} (x)`]) {
        assert.throws(() => checkStepSql(`SELECT ${q} AS id FROM t`), (e: unknown) => e instanceof StepSqlRefused && e.code === (q.includes('"') && (f === 'replace' || f === 'truncate') ? 'forbidden_keyword' : 'function_not_allowed'), q);
      }
    }
  });

  // Each listed function in the shape a real step writes it, and each syntax word that stands before a parenthesis (fictional names).
  const allowedShapes: [string, string][] = [
    ['aggregates', 'SELECT h.id AS id, COUNT(*) AS n, SUM(c.km) AS km, MIN(c.at) AS a, MAX(c.at) AS b, AVG(c.km) AS m FROM hub h JOIN car c ON (c.hub_id = h.id) GROUP BY h.id'],
    ['group_concat and json aggregates', "SELECT id, GROUP_CONCAT(DISTINCT name ORDER BY name SEPARATOR ',') AS names, JSON_ARRAYAGG(JSON_OBJECT('id', id)) AS j FROM hub GROUP BY id"],
    ['a window function', 'SELECT id, ROW_NUMBER() OVER (PARTITION BY hub_id ORDER BY at DESC) AS rn, LAG(at) OVER (ORDER BY at) AS prev FROM car'],
    ['conditionals', "SELECT id, IF(a > 0, 'y', 'n') AS f, IFNULL(b, 0) AS g, NULLIF(c, '') AS h, COALESCE(d, e, 0) AS i, GREATEST(a, b) AS j, LEAST(a, b) AS k, FIELD(s, 'a', 'b') AS l FROM t"],
    ['casts and conversions', "SELECT CAST(x AS DECIMAL(10, 2)) AS id, CAST(y AS UNSIGNED) AS u, CAST(z AS CHAR(10)) AS c, CONVERT(w, DECIMAL(12, 2)) AS w2, CONVERT(n USING utf8mb4) AS n2, CONV(h, 16, 10) AS cv, HEX(b) AS hx, UNHEX(h) AS uh FROM t"],
    ['a charset cast with a collation', 'SELECT CAST(x AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin AS id FROM t'],
    ['dates', "SELECT id, DATE(at) AS d, DATE_ADD(at, INTERVAL 1 DAY) AS d2, DATE_FORMAT(at, '%Y-%m-%d') AS d3, CONVERT_TZ(at, '+00:00', '+05:30') AS d4, TIMESTAMPDIFF(DAY, a, b) AS d5 FROM t"],
    ['strings', "SELECT id, CONCAT(a, b) AS c1, CONCAT_WS('-', a, b) AS c2, CHAR_LENGTH(a) AS c3, LENGTH(a) AS c4, LOWER(a) AS c5, UPPER(a) AS c6, TRIM(a) AS c7, LTRIM(a) AS c8, RTRIM(a) AS c9 FROM t"],
    ['more strings', "SELECT id, LPAD(a, 10, '0') AS p1, RPAD(a, 10, ' ') AS p2, LEFT(a, 2) AS l, RIGHT(a, 2) AS r, SUBSTR(a, 1, 3) AS s1, SUBSTRING(a, 2) AS s2, REPLACE(a, ' ', '') AS r1, SHA1(a) AS h FROM t"],
    ['regexps', "SELECT id FROM t WHERE REGEXP_LIKE(a, '^[0-9]+$') AND REGEXP_REPLACE(a, '[ -]', '') <> '' AND a REGEXP ('x|y') AND NOT (a RLIKE 'z')"],
    ['numbers', 'SELECT id, ABS(a) AS a1, ROUND(a, 2) AS a2, TRUNCATE(a, 0) AS a3, FLOOR(a) AS a4, CEIL(a) AS a5, CEILING(a) AS a6, MOD(a, 7) AS a7 FROM t'],
    ['json', "SELECT id, JSON_LENGTH(j) AS l, JSON_QUOTE(s) AS q, JSON_TYPE(j) AS ty, JSON_VALID(j) AS v FROM t"],
    ['json_table with a column list', "SELECT t.id AS id, j.a FROM t, JSON_TABLE(t.doc, '$[*]' COLUMNS (a INT PATH '$.a', b VARCHAR(255) PATH '$.b')) AS j"],
    ['postgres json, casts and to_char', "SELECT u.id::text AS id, x::numeric(10, 2) AS n, json_agg(json_build_object('id', r.id)) AS roles, to_char(at, 'YYYY') AS y FROM users u JOIN roles r ON r.uid = u.id GROUP BY u.id"],
    ['in, exists and a derived table', 'SELECT q.id FROM (SELECT id FROM t) AS q WHERE q.id IN (SELECT id FROM u) AND EXISTS (SELECT 1 FROM v) AND q.id = ANY (SELECT id FROM w)'],
    ['row comparisons, between, like and not', "SELECT id FROM t WHERE (a, b) > (1, 2) AND a BETWEEN (1) AND (2) AND name LIKE ('x%') AND NOT (a = 1) AND(b = 2) OR(c = 3)"],
    ['a join with on and using', 'SELECT a.id FROM a JOIN b USING (id) JOIN c ON a.id = c.id AND (c.x = 1)'],
    ['a cte with a column list, recursive and a second one', 'WITH RECURSIVE x (a, b) AS (SELECT 1, 2), y (c) AS (SELECT a FROM x) SELECT a AS id, c FROM x, y'],
    ['a cte inside a derived table', 'SELECT q.id FROM (WITH x (id) AS (SELECT 1) SELECT id FROM x) q'],
    ['values, union and limit', 'SELECT id FROM t WHERE id IN (VALUES (1), (2)) UNION (SELECT id FROM u LIMIT 1)'],
    ['case and a named window', 'SELECT id, CASE WHEN (a > 1) THEN (b) ELSE (c) END AS d, SUM(a) OVER w AS s FROM t WINDOW w AS (ORDER BY id)'],
  ];
  for (const [name, sql] of allowedShapes) {
    test(`accepts ${name}`, () => {
      assert.equal(checkStepSql(sql), sql);
    });
  }

  const refused: [string, unknown, StepSqlCode][] = [
    ['an unknown function', 'SELECT foo(1) AS id', 'function_not_allowed'],
    ['an unknown function after a comma', 'SELECT id, foo (id) AS x FROM t', 'function_not_allowed'],
    ['an unknown function after an operator', 'SELECT id FROM t WHERE id = foo(1)', 'function_not_allowed'],
    ['an unknown quoted function (postgres)', 'SELECT "foo"(1) AS id', 'function_not_allowed'],
    ['an unknown quoted function (mysql)', 'SELECT `foo` (1) AS id', 'function_not_allowed'],
    ['a quoted syntax word is a call (postgres)', 'SELECT id FROM t WHERE id "in"(1)', 'function_not_allowed'],
    ['a schema-qualified listed function', 'SELECT pg_catalog.lower(name) AS id FROM t', 'function_not_allowed'],
    ['a schema-qualified listed function in upper case', 'SELECT PG_CATALOG.LOWER(name) AS id FROM t', 'function_not_allowed'],
    ['a schema-qualified unknown function', 'SELECT s.f(x) AS id FROM t', 'function_not_allowed'],
    ['a schema-qualified quoted function', 'SELECT s."lower"(x) AS id FROM t', 'function_not_allowed'],
    ['an unlisted pure-looking function', 'SELECT md5(x) AS id FROM t', 'function_not_allowed'],
    ['an unlisted function with an alias is not a cte column list', 'SELECT md5(x) AS h, id FROM t', 'function_not_allowed'],
    ['an unlisted function after the cte list', 'WITH x AS (SELECT 1 AS a) SELECT a, md5(a) AS id FROM x', 'function_not_allowed'],
    ['an unlisted function after with rollup', 'SELECT a AS id FROM t GROUP BY a WITH ROLLUP HAVING md5(a) > 0', 'function_not_allowed'],
    ['version', 'SELECT version() AS id', 'function_not_allowed'],
    ['user', 'SELECT user() AS id', 'function_not_allowed'],
    ['database', 'SELECT database() AS id', 'function_not_allowed'],
    ['current_setting', "SELECT current_setting('x') AS id", 'forbidden_keyword'],
    ['now', 'SELECT now() AS id', 'function_not_allowed'],
    ['date_trunc', "SELECT date_trunc('day', at) AS id FROM t", 'function_not_allowed'],
    ['a type name called outside a cast', 'SELECT char(65) AS id', 'function_not_allowed'],
    ['a type name after a comma outside convert', 'SELECT id, decimal(1) AS x FROM t', 'function_not_allowed'],
    ['an unlisted function as the convert type', 'SELECT CONVERT(x, md5(y)) AS id FROM t', 'function_not_allowed'],
    ['a forbidden function keeps its code', "SELECT pg_read_file('x') AS id", 'forbidden_keyword'],
    ['a sleep keeps its code', 'SELECT pg_sleep(1) AS id', 'forbidden_keyword'],
    ['a schema-qualified sleep keeps its code', 'SELECT pg_catalog.pg_sleep(1) AS id', 'forbidden_keyword'],
    ['a second statement', 'SELECT 1; SELECT 2', 'multiple_statements'],
    ['a trailing semicolon', 'SELECT 1;', 'multiple_statements'],
    ['a line comment', 'SELECT 1 -- ; DROP TABLE hub', 'comment'],
    ['a block comment', 'SELECT 1 /* x */', 'comment'],
    ['a hash comment', 'SELECT 1 # x', 'comment'],
    ['an insert', 'INSERT INTO hub (id) VALUES (1)', 'forbidden_keyword'],
    ['a delete behind a with', 'WITH x AS (SELECT 1) DELETE FROM hub', 'forbidden_keyword'],
    ['an update', 'UPDATE hub SET name = 1', 'forbidden_keyword'],
    ['a locking read', 'SELECT id FROM hub FOR UPDATE', 'forbidden_keyword'],
    ['a shared locking read', 'SELECT id FROM hub FOR SHARE', 'forbidden_keyword'],
    ['a key share locking read', 'SELECT id FROM hub FOR KEY SHARE', 'forbidden_keyword'],
    ['a session setting changed by a function', "SELECT id, set_config('default_transaction_read_only', 'off', false) AS x FROM hub", 'forbidden_keyword'],
    ['a function that runs a sql string', "SELECT query_to_xml('delete from hub', true, false, '')", 'forbidden_keyword'],
    ['a cursor function that runs a sql string', "SELECT cursor_to_xml('c', 1, true, false, '')", 'forbidden_keyword'],
    ['a dblink write', "SELECT dblink_exec('x', 'delete from hub')", 'forbidden_keyword'],
    ['an advisory lock', 'SELECT pg_advisory_lock(1)', 'forbidden_keyword'],
    ['a session kill', 'SELECT pg_terminate_backend(1)', 'forbidden_keyword'],
    ['a cancel', 'SELECT pg_cancel_backend(1)', 'forbidden_keyword'],
    ['a config reload', 'SELECT pg_reload_conf()', 'forbidden_keyword'],
    ['a notify function', "SELECT pg_notify('c', 'x')", 'forbidden_keyword'],
    ['currval', "SELECT currval('s')", 'forbidden_keyword'],
    ['a server file stat', "SELECT pg_stat_file('x')", 'forbidden_keyword'],
    ['a mysql replica wait', "SELECT source_pos_wait('f', 1)", 'forbidden_keyword'],
    ['select into', "SELECT id INTO OUTFILE 'x' FROM hub", 'forbidden_keyword'],
    ['a function with an effect', "SELECT nextval('s')", 'forbidden_keyword'],
    ['ddl', 'CREATE TABLE t (a int)', 'forbidden_keyword'],
    ['a quoted session function (postgres)', `SELECT "set_config"('default_transaction_read_only', 'off', false) AS x`, 'forbidden_keyword'],
    ['a quoted advisory lock (postgres)', 'SELECT "pg_advisory_lock"(1)', 'forbidden_keyword'],
    ['a quoted sleep (postgres)', 'SELECT "pg_sleep" (1)', 'forbidden_keyword'],
    ['a quoted session kill (postgres)', 'SELECT "pg_terminate_backend"(1)', 'forbidden_keyword'],
    ['a schema-qualified quoted function (postgres)', `SELECT pg_catalog."set_config"('a', 'b', false)`, 'forbidden_keyword'],
    ['a quoted function in another case (postgres)', 'SELECT "PG_SLEEP"(1)', 'forbidden_keyword'],
    ['a quoted name that is not a plain name before a parenthesis (postgres)', 'SELECT "pg sleep"(1)', 'forbidden_keyword'],
    ['a quoted name with a doubled quote before a parenthesis (postgres)', 'SELECT "a""b"(1)', 'forbidden_keyword'],
    ['a quoted replace function (postgres)', `SELECT "replace"(name, 'a', 'b') FROM hub`, 'forbidden_keyword'],
    ['a quoted sleep (mysql)', 'SELECT `sleep`(0)', 'forbidden_keyword'],
    ['a quoted file read (mysql)', "SELECT `load_file`('x')", 'forbidden_keyword'],
    ['a quoted lock (mysql)', "SELECT `get_lock` ('x', 1)", 'forbidden_keyword'],
    ['a quoted truncate function (mysql)', 'SELECT `truncate`(km, 0) FROM car', 'forbidden_keyword'],
    ['not a select', 'SHOW TABLES', 'not_a_select'],
    ['a bound placeholder in the text', 'SELECT id FROM hub WHERE id > ?', 'placeholder'],
    ['a numbered placeholder', 'SELECT id FROM hub WHERE id > $1', 'placeholder'],
    // a `?` is refused in every quoted run too (mysql2 leaves a quoted `?` alone, but one rule for every driver leaves no surprise)
    ['a ? in a regexp literal', "SELECT id FROM hub WHERE name REGEXP 'a?'", 'placeholder'],
    ['a ? after a group in a regexp literal', "SELECT id FROM hub WHERE name REGEXP 'test(ing)?'", 'placeholder'],
    ['a ? in a double-quoted name', 'SELECT "x?" FROM hub', 'placeholder'],
    ['a ? in a backquoted name', 'SELECT `a?` FROM hub', 'placeholder'],
    ['a ? escaped by a backslash in a literal', String.raw`SELECT id FROM hub WHERE name REGEXP 'a\?'`, 'placeholder'],
    ['a ? next to a doubled quote in a literal', "SELECT id FROM hub WHERE name = 'it''s?'", 'placeholder'],
    [
      'a ? in a literal inside a case with a regexp (a real step shape)',
      String.raw`SELECT h.id AS id, CASE WHEN h.name REGEXP '^(test|demo)[ -]?[0-9]*$' THEN 'test' WHEN h.code REGEXP '^([0-9])\\1+$' THEN 'junk' ELSE 'real' END AS kind, h.updated_at AS updated_at FROM hub h`,
      'placeholder',
    ],
    // large objects and system collations (postgres): each writes server state
    ['a large object create', 'SELECT lo_creat(-1) AS id', 'forbidden_keyword'],
    ['a large object create with an oid', 'SELECT lo_create(0) AS id', 'forbidden_keyword'],
    ['a large object from bytes', "SELECT lo_from_bytea(0, 'x') AS id", 'forbidden_keyword'],
    ['a large object write', "SELECT lo_put(1, 0, 'x') AS id", 'forbidden_keyword'],
    ['a large object open', 'SELECT lo_open(1, 131072) AS id', 'forbidden_keyword'],
    ['a large object close', 'SELECT lo_close(0) AS id', 'forbidden_keyword'],
    ['a quoted large object create', 'SELECT "lo_create"(0) AS id', 'forbidden_keyword'],
    ['a large object write by field notation', 'SELECT (s.o)."lo_put" AS id FROM s', 'forbidden_keyword'],
    ['a large object lowrite by field notation', 'SELECT (1).lowrite AS id', 'forbidden_keyword'],
    ['a quoted large object lowrite by field notation', 'SELECT (1)."lowrite" AS id', 'forbidden_keyword'],
    ['a large object loread by field notation', 'SELECT (1).loread AS id', 'forbidden_keyword'],
    ['a quoted large object loread by field notation', 'SELECT (1)."loread" AS id', 'forbidden_keyword'],
    ['a large object truncate by field notation', 'SELECT (1).lo_truncate AS id', 'forbidden_keyword'],
    ['a quoted large object truncate by field notation', 'SELECT (1)."lo_truncate" AS id', 'forbidden_keyword'],
    ['a large object truncate64 by field notation', 'SELECT (1).lo_truncate64 AS id', 'forbidden_keyword'],
    ['a quoted large object truncate64 by field notation', 'SELECT (1)."lo_truncate64" AS id', 'forbidden_keyword'],
    ['a system collation import', "SELECT pg_import_system_collations('pg_catalog'::regnamespace) AS id", 'forbidden_keyword'],
    ['a system collation import by field notation', 'SELECT (s.n).pg_import_system_collations AS id FROM s', 'forbidden_keyword'],
    ['a backslash', "SELECT 'a\\' FROM hub", 'backslash'],
    ['a backslash before the closing quote of a string', String.raw`SELECT id FROM hub WHERE name = 'a\' OR 1 = 1 OR name = '`, 'backslash'],
    ['a backslash before the closing quote of a double-quoted run', String.raw`SELECT "a\" FROM hub`, 'backslash'],
    ['a backslash before the closing quote of a backquoted name', 'SELECT `a\\` FROM hub', 'backslash'],
    ['an escaped pair then an escaped quote', String.raw`SELECT 'a\\\'' FROM hub`, 'backslash'],
    ['a backslash outside a string', String.raw`SELECT id \ FROM hub`, 'backslash'],
    ['a postgres escape string', "SELECT E'x' FROM hub", 'escape_string'],
    ['a lower-case escape string', "SELECT e'x' FROM hub", 'escape_string'],
    ['a unicode escape string', "SELECT U&'x' FROM hub", 'escape_string'],
    ['a unicode escape name', 'SELECT U&"x" FROM hub', 'escape_string'],
    ['a set that is not a character set', 'SELECT 1 AS id SET x = 1', 'forbidden_keyword'],
    ['a session variable set', 'SELECT 1 FROM hub, (SELECT 1) s SET @x = 1', 'forbidden_keyword'],
    ['a bare set word', 'SELECT set FROM hub', 'forbidden_keyword'],
    ['a replace statement inside a with', 'WITH x AS (SELECT 1) REPLACE INTO hub SELECT * FROM x', 'forbidden_keyword'],
    ['replace as a word', 'SELECT id FROM hub REPLACE hub', 'forbidden_keyword'],
    ['truncate as a word', 'WITH x AS (SELECT 1) TRUNCATE hub', 'forbidden_keyword'],
    ['a parenthesis that closes the derived table early', 'SELECT 1) UNION (SELECT 2', 'unbalanced'],
    ['a parenthesis left open', 'SELECT (1', 'unbalanced'],
    ['an unterminated string', "SELECT 'x", 'unterminated'],
    // Postgres field notation: `(x)."name"` and `(x).name` are calls to name(x), so a forbidden function is refused in every quoted name
    ['a quoted advisory lock by field notation (postgres)', 'SELECT (s.d)."pg_advisory_lock" AS id FROM s', 'forbidden_keyword'],
    ['a quoted session kill by field notation (postgres)', 'SELECT (s.p)."pg_terminate_backend" AS id FROM s', 'forbidden_keyword'],
    ['a quoted sleep by field notation (postgres)', 'SELECT (s.d)."pg_sleep" AS id FROM s', 'forbidden_keyword'],
    ['a quoted sleep by field notation in another case', 'SELECT (s.d) . "PG_SLEEP" AS id FROM s', 'forbidden_keyword'],
    ['a backquoted sleep as a field', 'SELECT (x).`pg_sleep` AS id FROM x', 'forbidden_keyword'],
    ['a sleep for by field notation', 'SELECT (s.d).pg_sleep_for AS id FROM s', 'forbidden_keyword'],
    ['a sleep until by field notation', 'SELECT (s.d).pg_sleep_until AS id FROM s', 'forbidden_keyword'],
    ['an advisory unlock by field notation', 'SELECT (s.k).pg_advisory_unlock AS id FROM s', 'forbidden_keyword'],
    ['an unnest by field notation', 'SELECT (s.a).unnest AS id FROM s', 'forbidden_keyword'],
    ['a setting read by field notation', 'SELECT (s.n).current_setting AS id FROM s', 'forbidden_keyword'],
    ['a quoted setting read by field notation', 'SELECT (s.n)."current_setting" AS id FROM s', 'forbidden_keyword'],
    // look-alike letters, names that start with a digit, and MySQL variables
    ['a look-alike letter in a file read (mysql)', "SELECT load_fil\u00e9('x') AS id", 'non_ascii'],
    ['a look-alike letter in a lock (mysql)', "SELECT get_loc\u0137('x', 1) AS id", 'non_ascii'],
    ['a name that starts with a digit', 'SELECT 9lower(x) AS id FROM t', 'bad_name'],
    ['a number with a name stuck to it', 'SELECT 1e5x AS id FROM t', 'bad_name'],
    ['a hex number with a name stuck to it', 'SELECT 0x1Fg AS id FROM t', 'bad_name'],
    ['a variable assignment', 'SELECT @a := 5 AS id', 'variable'],
    ['a variable read', 'SELECT @a AS id', 'variable'],
    ['a server variable read', 'SELECT @@version AS id', 'variable'],
    ['an assignment without a variable', 'SELECT a := 5 AS id FROM t', 'variable'],
    ['nothing', '   ', 'empty'],
    ['not a string', 42, 'empty'],
  ];
  for (const [name, sql, code] of refused) {
    test(`refuses ${name}`, () => {
      assert.throws(
        () => checkStepSql(sql),
        (e: unknown) => e instanceof StepSqlRefused && e.code === code && !String(sql).trim().split(/\s+/).some((w) => w.length > 6 && e.message.includes(w)),
      );
    });
  }
});

describe('[platform] migrate-kit query.sql through a source', () => {
  for (const kind of ['mysql', 'postgres'] as const) {
    test(`a join or group query pages across batches, ties on the change time are ordered by id, every row once (${kind})`, async () => {
      const f = fakeDriver(kind, hubs());
      const source = await openSource(kind, 'x://u:secret-pw@db.example.test/legacy', { connect: async () => f.driver, batchSize: 3 });
      const batches = await collect(source.batches(query));
      assert.deepEqual(batches.map((b) => b.length), [3, 3, 1]);
      const ids = batches.flat().map((r) => r.id);
      assert.deepEqual(ids, [1, 3, 5, 7, 2, 4, 6]); // by (updated_at, id)
      assert.equal(new Set(ids).size, 7);
      const reads = f.reads();
      assert.equal(reads.length, 3);
      for (const r of reads) {
        assert.match(r.sql, /^SELECT .* FROM \(SELECT h\.id AS id/);
        assert.match(r.sql, /\) AS [`"]q[`"]/);
        assert.match(r.sql, /ORDER BY .*updated_at.*, .*id.* LIMIT 3$/);
        assert.ok(!r.sql.includes('2026-01'), 'a value is never part of the text');
      }
      assert.deepEqual(reads[0]!.params, []);
      assert.equal(reads[1]!.params.length, kind === 'postgres' ? 2 : 3); // the watermark only, bound
      assert.ok(reads[1]!.params.includes(source.watermark(query, batches[0]![2]!).id));
    });

    test(`it resumes after a watermark (${kind})`, async () => {
      const f = fakeDriver(kind, hubs());
      const source = await openSource(kind, 'x://u:p@h/d', { connect: async () => f.driver, batchSize: 3 });
      const rest = await collect(source.batches(query, { id: 5, updatedAt: '2026-01-01T00:00:00Z' }));
      assert.deepEqual(rest.flat().map((r) => r.id), [7, 2, 4, 6]);
    });

    test(`a second statement or a write is refused before any read, and the guard still applies (${kind})`, async () => {
      const f = fakeDriver(kind, hubs());
      const source = await openSource(kind, 'x://u:p@h/d', { connect: async () => f.driver });
      const before = f.log.length;
      for (const sql of ['SELECT 1 AS id; DROP TABLE hub', 'DELETE FROM hub', 'SELECT id FROM hub -- x']) {
        assert.throws(() => source.batches({ ...query, sql }), StepSqlRefused, sql);
      }
      assert.equal(f.log.length, before); // nothing was sent
      // the type refuses both forms as well (the expect-error lines fail the type check if it stops refusing them)
      // @ts-expect-error neither a table nor a sql
      assert.throws(() => source.batches({ columns: COLUMNS, id: 'id' }), TypeError);
      // @ts-expect-error both a table and a sql
      assert.throws(() => source.batches({ ...query, table: 'hub' }), TypeError);
      const writable = fakeDriver(kind, hubs(), { writable: true });
      await assert.rejects(openSource(kind, 'x://u:p@h/d', { connect: async () => writable.driver }), SourceRefused);
      assert.equal(writable.reads().length, 0);
    });

    test(`a result without its id or change column fails clearly, with no sql and no credentials in the error (${kind})`, async () => {
      const missing = fakeDriver(kind, hubs().map(({ id: _id, ...r }) => r));
      const s1 = await openSource(kind, 'x://u:secret-pw@db.example.test/legacy', { connect: async () => missing.driver });
      await assert.rejects(collect(s1.batches(query)), (e: unknown) => e instanceof SourceError && /does not return all of its columns/.test(e.message) && !/secret-pw|db\.example|SELECT|hub/.test(e.message));
      const code = kind === 'postgres' ? '42703' : 'ER_BAD_FIELD_ERROR';
      const bad = fakeDriver(kind, hubs(), { fail: Object.assign(new Error('column "id" does not exist at x://u:secret-pw@db.example.test'), { code }) });
      const s2 = await openSource(kind, 'x://u:secret-pw@db.example.test/legacy', { connect: async () => bad.driver });
      await assert.rejects(collect(s2.batches(query)), (e: unknown) => e instanceof SourceError && /does not return all of its columns/.test(e.message) && !/secret-pw|db\.example|SELECT/.test(e.message));
    });

    test(`a row with no id, or one id on two rows, stops the read before any row is returned (${kind})`, async () => {
      for (const [over, code, re] of [[{ nullId: true }, 'null_id', /no id/], [{ dupId: true }, 'duplicate_id', /must be unique/]] as const) {
        const f = fakeDriver(kind, hubs(), over);
        const source = await openSource(kind, 'x://u:secret-pw@db.example.test/legacy', { connect: async () => f.driver, batchSize: 2 });
        await assert.rejects(collect(source.batches(query)), (e: unknown) => e instanceof SourceError && e.code === code && re.test(e.message) && !/secret-pw|db\.example|SELECT/.test(e.message));
        assert.equal(f.reads().length, 0); // no data batch was read
      }
    });

    test(`the keyset values are bound parameters, never part of the sql text (${kind})`, async () => {
      const f = fakeDriver(kind, hubs());
      const source = await openSource(kind, 'x://u:p@h/d', { connect: async () => f.driver, batchSize: 2 });
      const got = await collect(source.batches({ ...query, since: { column: 'updated_at', value: '2026-01-01T00:00:00Z' } }, { id: 1, updatedAt: '2026-01-01T00:00:00Z' }));
      assert.deepEqual(got.flat().map((r) => r.id), [3, 5, 7, 2, 4, 6]);
      const reads = f.reads();
      assert.ok(reads.length > 1);
      for (const r of reads) {
        assert.ok(!r.sql.replace(JOIN_SQL, '').includes('2026'), 'no timestamp in the text');
        assert.ok(!/[=<>]\s*\d/.test(r.sql.replace(JOIN_SQL, '')), 'no id value compared in the text');
      }
      // the since value, then the watermark (time, id), all bound; Postgres compares one row, MySQL spells the time twice
      const ts = '2026-01-01T00:00:00Z';
      assert.deepEqual(reads[0]!.params, kind === 'postgres' ? [ts, ts, 1] : [ts, ts, ts, 1]);
    });

    test(`a query without a change column pages by id alone, every row once (${kind})`, async () => {
      const f = fakeDriver(kind, hubs());
      const source = await openSource(kind, 'x://u:p@h/d', { connect: async () => f.driver, batchSize: 3 });
      const byId = { sql: JOIN_SQL, columns: COLUMNS, id: 'id' };
      const batches = await collect(source.batches(byId));
      assert.deepEqual(batches.map((b) => b.map((r) => r.id)), [[1, 2, 3], [4, 5, 6], [7]]);
      assert.deepEqual(f.reads().map((r) => r.params), [[], [3], [6]]);
      for (const r of f.reads()) assert.match(r.sql, /ORDER BY [`"]id[`"] LIMIT 3$/);
    });

    test(`a step sql that returns one column name twice fails clearly, without driver text (${kind})`, async () => {
      for (const code of kind === 'postgres' ? ['42701', '42702'] : ['ER_DUP_FIELDNAME']) {
        const f = fakeDriver(kind, hubs(), { fail: Object.assign(new Error('duplicate column "name" at x://u:secret-pw@db.example.test'), { code }) });
        const source = await openSource(kind, 'x://u:secret-pw@db.example.test/legacy', { connect: async () => f.driver });
        await assert.rejects(collect(source.batches(query)), (e: unknown) => e instanceof SourceError && e.message === 'the step sql returns the same column name twice');
      }
    });

    test(`a failing read of a sql query leaks neither the url, a value nor the sql (${kind})`, async () => {
      const f = fakeDriver(kind, hubs(), { fail: Object.assign(new Error('boom x://u:secret-pw@db.example.test Hub 3'), { code: 'EPIPE' }) });
      const source = await openSource(kind, 'x://u:secret-pw@db.example.test/legacy', { connect: async () => f.driver });
      await assert.rejects(collect(source.batches(query)), (e: unknown) => e instanceof SourceError && e.message === 'reading the step sql failed (EPIPE)');
    });
  }
});

describe('[platform] migrate-kit query.sql in a read-only transaction', () => {
  /** Each statement that reads the step sql (probes and batches) sits in BEGIN READ ONLY, SHOW transaction_read_only, <it>, ROLLBACK. */
  const assertWrapped = (log: { sql: string }[]) => {
    const stepReads = log.map((l, i) => [l.sql, i] as const).filter(([s]) => /\bfrom\s+\(/i.test(s));
    assert.ok(stepReads.length > 0);
    for (const [s, i] of stepReads) {
      assert.match(log[i - 2]?.sql ?? '', /^BEGIN READ ONLY$/, `not in a read-only transaction: ${s}`);
      assert.match(log[i - 1]?.sql ?? '', /^SHOW transaction_read_only$/);
      assert.match(log[i + 1]?.sql ?? '', /^ROLLBACK$/);
    }
    assert.ok(!log.some((l) => /\bcommit\b|^end\b/i.test(l.sql)), 'never committed');
  };

  test('every read of a step sql runs inside BEGIN READ ONLY and is rolled back, never committed, on postgres', async () => {
    const f = fakeDriver('postgres', hubs());
    const source = await openSource('postgres', 'x://u:p@h/d', { connect: async () => f.driver, batchSize: 4 });
    await collect(source.batches(query));
    assertWrapped(f.log);
    assert.equal(f.log.filter((l) => /^BEGIN/.test(l.sql)).length, f.log.filter((l) => /^ROLLBACK/.test(l.sql)).length);
    assert.equal(f.log.filter((l) => /\bfrom\s+\(/i.test(l.sql)).length, 3 + 2); // null id, duplicate id, null change time; two batches
  });

  test('a read that fails inside the transaction is still rolled back, on postgres', async () => {
    const f = fakeDriver('postgres', hubs(), { fail: Object.assign(new Error('boom'), { code: 'EPIPE' }) });
    const source = await openSource('postgres', 'x://u:p@h/d', { connect: async () => f.driver });
    await assert.rejects(collect(source.batches(query)), SourceError);
    assertWrapped(f.log);
    assert.match(f.log[f.log.length - 1]!.sql, /^ROLLBACK$/);
  });

  test('a read that times out inside the transaction is still rolled back, on postgres', async () => {
    const f = fakeDriver('postgres', hubs());
    const hang: Driver = { query: (sql, params) => (/order by/i.test(sql) ? new Promise(() => f.log.push({ sql, params: params ?? [] })) : f.driver.query(sql, params)), close: async () => {} };
    const source = await openSource('postgres', 'x://u:p@h/d', { connect: async () => hang, queryTimeoutMs: 30 });
    await assert.rejects(collect(source.batches(query)), (e: unknown) => e instanceof SourceError && /timed out/.test(e.message));
    assert.match(f.log[f.log.length - 1]!.sql, /^ROLLBACK$/);
    assertWrapped(f.log);
  });

  test('a transaction that is not read-only stops the read before the step sql runs, and is rolled back, on postgres', async () => {
    const f = fakeDriver('postgres', hubs(), { txOff: true });
    const source = await openSource('postgres', 'x://u:p@h/d', { connect: async () => f.driver });
    await assert.rejects(collect(source.batches(query)), (e: unknown) => e instanceof SourceRefused && /not read-only/.test(e.message));
    assert.equal(f.log.filter((l) => /\bfrom\s+\(/i.test(l.sql)).length, 0);
    assert.deepEqual(f.log.slice(-3).map((l) => l.sql), ['BEGIN READ ONLY', 'SHOW transaction_read_only', 'ROLLBACK']);
  });

  test('the set_config attack is refused before it is sent, so the session stays read-only', async () => {
    const f = fakeDriver('postgres', hubs());
    const source = await openSource('postgres', 'x://u:p@h/d', { connect: async () => f.driver });
    const before = f.log.length;
    const attack = "SELECT id, set_config('default_transaction_read_only','off',false) AS x FROM hub";
    assert.throws(() => source.batches({ ...query, sql: attack }), (e: unknown) => e instanceof StepSqlRefused && e.code === 'forbidden_keyword');
    assert.equal(f.log.length, before);
  });

  test('mysql reads are not wrapped in a transaction', async () => {
    const f = fakeDriver('mysql', hubs());
    const source = await openSource('mysql', 'x://u:p@h/d', { connect: async () => f.driver });
    await collect(source.batches(query));
    assert.ok(!f.log.some((l) => /^(BEGIN|ROLLBACK)/i.test(l.sql)));
  });
});

describe('[platform] migrate-kit step with query.sql', () => {
  const def = (q: Record<string, unknown>) =>
    defineStep<unknown, unknown>({ id: 'hubs', source: { source: 'legacy', sql: 'unused' }, query: q as never, transform: () => ({ rows: [] }), target: { table: 'hubs', legacyKey: 'id' } });
  test('a step takes a sql query, and refuses a bad one, or a table with it, where it is written', () => {
    assert.equal(def(query).query?.sql, JOIN_SQL);
    assert.throws(() => def({ ...query, sql: 'SELECT 1; SELECT 2' }), /sql is refused \(multiple_statements\)/);
    assert.throws(() => def({ ...query, table: 'hub' }), /table or a sql, not both/);
    assert.throws(() => def({ columns: COLUMNS, id: 'id' }), /table or a sql/);
    assert.throws(() => def({ ...query, columns: ['name', 'cars'] }), /id column/);
    assert.equal(def({ table: 'hub', columns: COLUMNS, id: 'id', updatedAt: 'updated_at' }).query?.table, 'hub'); // the plain form is unchanged
  });
});
