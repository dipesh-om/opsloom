import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadDriver, openSource, SourceError, SourceRefused, type Driver, type Row } from './source.ts';

type Dialect = 'mysql' | 'postgres';

/** A fake driver: answers the guard's questions from `cfg`, serves `data` by keyset, and records every statement. */
function fakeDriver(dialect: Dialect, data: Row[], cfg: { readOnly?: boolean; grants?: string[]; writableTables?: string[]; setIgnored?: boolean } = {}) {
  const log: { sql: string; params: unknown[] }[] = [];
  let readOnly = cfg.readOnly ?? false;
  let closed = false;
  const driver: Driver = {
    async query(sql, params = []) {
      log.push({ sql, params });
      if (/transaction_read_only/i.test(sql) && /^\s*select/i.test(sql)) return [{ ro: readOnly ? 1 : 0, transaction_read_only: readOnly ? 'on' : 'off' }];
      if (/^\s*show\s+transaction_read_only/i.test(sql)) return [{ transaction_read_only: readOnly ? 'on' : 'off' }];
      if (/^\s*set\s/i.test(sql)) {
        if (!cfg.setIgnored) readOnly = true;
        return [];
      }
      if (/^\s*show\s+grants/i.test(sql)) return (cfg.grants ?? ["GRANT SELECT ON `legacy`.* TO 'reader'@'%'"]).map((g) => ({ 'Grants for reader@%': g }));
      if (/has_table_privilege/i.test(sql)) return (cfg.writableTables ?? []).map((t) => ({ t }));
      if (/\bis null\b/i.test(sql)) return data.filter((r) => r.updated_at === null).slice(0, 1).map(() => ({ x: 1 }));
      // a data read: keyset by (updated_at, id) or (id), page size from the LIMIT
      const limit = Number(/limit\s+(\d+)/i.exec(sql)?.[1]);
      const byTime = /updated_at/i.test(sql.split(/order by/i)[1] ?? '');
      let rows = [...data].sort((a, b) => (byTime ? String(a.updated_at).localeCompare(String(b.updated_at)) || Number(a.id) - Number(b.id) : Number(a.id) - Number(b.id)));
      if (params.length === 1) rows = rows.filter((r) => Number(r.id) > Number(params[0]));
      if (params.length === 3) rows = rows.filter((r) => String(r.updated_at) > String(params[0]) || (String(r.updated_at) === String(params[1]) && Number(r.id) > Number(params[2])));
      if (params.length === 2) rows = rows.filter((r) => String(r.updated_at) > String(params[0]) || (String(r.updated_at) === String(params[0]) && Number(r.id) > Number(params[1])));
      return rows.slice(0, limit);
    },
    async close() {
      closed = true;
    },
  };
  return { driver, log, isClosed: () => closed, reads: () => log.filter((l) => /^\s*select\b[\s\S]*\bfrom\s+[`"]?\w+/i.test(l.sql) && /limit/i.test(l.sql)) };
}

const people = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `Person ${i + 1}`, updated_at: `2026-01-${String(1 + (i % 9)).padStart(2, '0')}T00:00:00.000Z` }));
const connectTo = (d: Driver) => async () => d;
const collect = async (it: AsyncIterable<Row[]>): Promise<Row[][]> => {
  const out: Row[][] = [];
  for await (const b of it) out.push(b);
  return out;
};

describe('[platform] migrate-kit read-only sources', () => {
  for (const dialect of ['mysql', 'postgres'] as const) {
    test(`refuses_writable_source (${dialect})`, async () => {
      const writable =
        dialect === 'mysql'
          ? fakeDriver('mysql', people(3), { grants: ["GRANT SELECT, INSERT ON `legacy`.* TO 'app'@'%'"] })
          : fakeDriver('postgres', people(3), { writableTables: ['public.person'] });
      await assert.rejects(openSource(dialect, 'mysql://u:secret-pw@db.example.test/legacy', { connect: connectTo(writable.driver) }), (e: unknown) => e instanceof SourceRefused && !/secret-pw|db\.example\.test/.test(e.message));
      assert.equal(writable.reads().length, 0); // no SELECT of data ever ran
      assert.equal(writable.isClosed(), true); // and the connection was dropped
    });
  }

  test('refuses_writable_source: every write grant spelling, and ones it cannot read', async () => {
    for (const grant of ["GRANT UPDATE ON `legacy`.`person` TO 'a'@'%'", "GRANT DELETE ON *.* TO 'a'@'%'", "GRANT ALL PRIVILEGES ON `legacy`.* TO 'a'@'%'", "GRANT select, insert ON `legacy`.* TO 'a'@'%'"]) {
      const f = fakeDriver('mysql', people(1), { grants: ["GRANT SELECT ON `legacy`.* TO 'a'@'%'", grant] });
      await assert.rejects(openSource('mysql', 'mysql://x', { connect: connectTo(f.driver) }), SourceRefused, grant);
    }
    // a read-only grant list passes; an empty or unreadable one is refused (fail closed)
    await openSource('mysql', 'mysql://x', { connect: connectTo(fakeDriver('mysql', people(1)).driver) });
    await assert.rejects(openSource('mysql', 'mysql://x', { connect: connectTo(fakeDriver('mysql', people(1), { grants: [] }).driver) }), SourceRefused);
  });

  test('refuses_a_session_that_stays_writable', async () => {
    for (const dialect of ['mysql', 'postgres'] as const) {
      const f = fakeDriver(dialect, people(1), { setIgnored: true });
      await assert.rejects(openSource(dialect, 'x://y', { connect: connectTo(f.driver) }), SourceRefused, dialect);
      assert.equal(f.reads().length, 0);
    }
  });

  test('a_source_that_cannot_connect_is_refused_without_the_url', async () => {
    const connect = async (url: string): Promise<Driver> => {
      throw new Error(`connect ECONNREFUSED ${url}`);
    };
    await assert.rejects(openSource('postgres', 'postgres://u:secret-pw@db.example.test/legacy', { connect }), (e: unknown) => e instanceof SourceRefused && !/secret-pw|db\.example\.test/.test(e.message));
    await assert.rejects(openSource('oracle' as 'mysql', 'x://y', { connect }), SourceRefused);
  });

  for (const dialect of ['mysql', 'postgres'] as const) {
    test(`sets_session_read_only (${dialect})`, async () => {
      const f = fakeDriver(dialect, people(2));
      const src = await openSource(dialect, 'x://y', { connect: connectTo(f.driver) });
      await collect(src.batches({ table: 'person', columns: ['id', 'name'], id: 'id' }));
      const sqls = f.log.map((l) => l.sql);
      const setAt = sqls.findIndex((s) => (dialect === 'mysql' ? /^SET SESSION TRANSACTION READ ONLY$/i : /^SET default_transaction_read_only = on$/i).test(s.trim()));
      const firstRead = sqls.findIndex((s) => /\blimit\b/i.test(s));
      assert.ok(setAt >= 0, 'the session is set read-only');
      assert.ok(setAt < firstRead, 'before the first data read');
      assert.ok(!sqls.some((s) => /^\s*(insert|update|delete|drop|alter|create|truncate)\b/i.test(s)), 'and nothing else but reads');
      await src.close();
      assert.equal(f.isClosed(), true);
    });
  }

  test('keyset_batches_cover_all_rows_once', async () => {
    for (const dialect of ['mysql', 'postgres'] as const) {
      const f = fakeDriver(dialect, people(12));
      const src = await openSource(dialect, 'x://y', { connect: connectTo(f.driver), batchSize: 5 });
      const byId = await collect(src.batches({ table: 'person', columns: ['id', 'name'], id: 'id' }));
      assert.deepEqual(byId.map((b) => b.length), [5, 5, 2]);
      assert.deepEqual(byId.flat().map((r) => r.id), Array.from({ length: 12 }, (_, i) => i + 1)); // each row once, in key order
      const byTime = await collect(src.batches({ table: 'person', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' }));
      const ids = byTime.flat().map((r) => r.id);
      assert.equal(ids.length, 12);
      assert.equal(new Set(ids).size, 12);
      // an exact multiple ends cleanly: 10 rows in batches of 5 is two batches, not two plus an empty one
      const ten = await openSource(dialect, 'x://y', { connect: connectTo(fakeDriver(dialect, people(10)).driver), batchSize: 5 });
      assert.deepEqual((await collect(ten.batches({ table: 'person', columns: ['id'], id: 'id' }))).map((b) => b.length), [5, 5]);
      assert.deepEqual(await collect(ten.batches({ table: 'person', columns: ['id'], id: 'id' }, { id: 10 })), []);
    }
  });

  test('default_batch_is_5000', async () => {
    const f = fakeDriver('postgres', people(3));
    const src = await openSource('postgres', 'x://y', { connect: connectTo(f.driver) });
    await collect(src.batches({ table: 'person', columns: ['id'], id: 'id' }));
    assert.match(f.reads()[0]!.sql, /limit 5000\b/i);
  });

  test('resumes_after_watermark', async () => {
    for (const dialect of ['mysql', 'postgres'] as const) {
      const f = fakeDriver(dialect, people(12));
      const src = await openSource(dialect, 'x://y', { connect: connectTo(f.driver), batchSize: 5 });
      const q = { table: 'person', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
      const all = await collect(src.batches(q));
      // take the watermark after the first batch (what a checkpoint holds), then resume: the rest, with no repeats
      const first = all[0]!;
      const wm = src.watermark(q, first[first.length - 1]!);
      assert.deepEqual(JSON.parse(JSON.stringify(wm)), wm); // checkpoint-safe
      const rest = await collect(src.batches(q, wm));
      assert.deepEqual([...first, ...rest.flat()].map((r) => r.id), all.flat().map((r) => r.id));
      const seenIds = new Set(first.map((r) => r.id));
      assert.ok(rest.flat().every((r) => !seenIds.has(r.id)));
    }
  });

  test('since_limits_every_batch_to_rows_at_or_after_a_time', async () => {
    for (const dialect of ['mysql', 'postgres'] as const) {
      const f = fakeDriver(dialect, people(4));
      const src = await openSource(dialect, 'x://y', { connect: connectTo(f.driver), batchSize: 10 });
      const q = { table: 'person', columns: ['id', 'updated_at'], id: 'id', updatedAt: 'updated_at', since: { column: 'updated_at', value: '2026-01-02 00:00:00+00' } };
      await collect(src.batches(q));
      const first = f.reads().find((r) => /ORDER BY/i.test(r.sql))!;
      assert.match(first.sql, /updated_at\W+>= /);
      assert.deepEqual(first.params, ['2026-01-02 00:00:00+00']);
      // after a first batch the keyset condition is ANDed in, so the time limit still holds
      const wm = src.watermark(q, { id: 2, updated_at: '2026-01-02T00:00:00.000Z' });
      await collect(src.batches(q, wm));
      const resumed = f.reads().filter((r) => /ORDER BY/i.test(r.sql)).at(-1)!;
      assert.equal(resumed.params[0], '2026-01-02 00:00:00+00');
      assert.deepEqual(resumed.params.slice(0, 2), ['2026-01-02 00:00:00+00', wm.updatedAt]);
      if (dialect === 'postgres') {
        assert.match(resumed.sql, /\$1\b.*\(.*\$2.*\$3/s); // the keyset parameters come after the since value
        assert.deepEqual(resumed.params, ['2026-01-02 00:00:00+00', wm.updatedAt, wm.id]);
      }
      assert.match(resumed.sql, />= .*\bAND\b \(/is);
      assert.throws(() => src.batches({ ...q, since: { column: 'x; drop', value: 'v' } }), /identifier/);
      assert.throws(() => src.batches({ ...q, since: { column: 'updated_at', value: 5 as unknown as string } }), /since/);
    }
  });

  test('identifiers_are_validated_and_values_are_parameters', async () => {
    const f = fakeDriver('mysql', people(2));
    const src = await openSource('mysql', 'x://y', { connect: connectTo(f.driver) });
    for (const bad of [{ table: 'person; drop table x' }, { columns: ['id', 'name`'] }, { id: 'id desc' }, { updatedAt: "u' or '1'='1" }]) {
      assert.throws(() => src.batches({ table: 'person', columns: ['id'], id: 'id', ...bad }), /identifier/);
    }
    await collect(src.batches({ table: 'legacy.person', columns: ['id'], id: 'id' }, { id: "1'; drop table x; --" }));
    const read = f.reads().at(-1)!;
    assert.ok(!read.sql.includes('drop table'));
    assert.deepEqual(read.params, ["1'; drop table x; --"]);
  });

  test('a_null_updated_at_stops_the_read_without_echoing_values', async () => {
    const data = [...people(2), { id: 3, name: 'Fictional Person', updated_at: null }];
    const f = fakeDriver('postgres', data);
    const src = await openSource('postgres', 'x://y', { connect: connectTo(f.driver) });
    await assert.rejects(collect(src.batches({ table: 'person', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' })), (e: unknown) => e instanceof Error && !/Fictional/.test(e.message));
  });

  test('a_failing_read_does_not_leak_values_or_the_url', async () => {
    const f = fakeDriver('mysql', people(1));
    const base = f.driver.query;
    f.driver.query = async (sql, params) => {
      if (/\blimit\b/i.test(sql)) throw new Error("Duplicate entry 'fictional@example.test' for key 'x' at db.example.test");
      return base(sql, params);
    };
    const src = await openSource('mysql', 'mysql://u:secret-pw@db.example.test/l', { connect: connectTo(f.driver) });
    await assert.rejects(collect(src.batches({ table: 'person', columns: ['id'], id: 'id' })), (e: unknown) => e instanceof Error && !/fictional@|example\.test|secret-pw/.test(e.message));
  });

  test('watermarks_keep_the_sources_own_timestamp_text', async () => {
    // microseconds and zone survive a checkpoint round trip, whatever the machine's TZ: the text goes back to the database as it came
    const text = '2026-01-02 03:04:05.123456+05:30';
    const f = fakeDriver('postgres', [{ id: 1, name: 'A', updated_at: text }]);
    const src = await openSource('postgres', 'x://y', { connect: connectTo(f.driver) });
    const q = { table: 'person', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
    const [[row]] = await collect(src.batches(q));
    const wm = src.watermark(q, row!);
    assert.deepEqual(wm, { id: 1, updatedAt: text });
    // a driver that hands back a Date (it would lose microseconds and read zone-less values as local time) is an error, not a guess
    assert.throws(() => src.watermark(q, { id: 1, updated_at: new Date('2026-01-02T03:04:05.123Z') }), SourceError);
    assert.deepEqual(await collect(src.batches(q, wm)), []); // resuming from it finds nothing after the only row
  });

  test('null_change_times_are_found_before_the_first_batch', async () => {
    // more good rows than one batch, and the NULL row sorts last: a batch-by-batch check would never see it
    const data = [...people(12), { id: 99, name: 'Fictional Person', updated_at: null }];
    for (const dialect of ['mysql', 'postgres'] as const) {
      const f = fakeDriver(dialect, data);
      const src = await openSource(dialect, 'x://y', { connect: connectTo(f.driver), batchSize: 5 });
      await assert.rejects(collect(src.batches({ table: 'person', columns: ['id', 'updated_at'], id: 'id', updatedAt: 'updated_at' })), (e: unknown) => e instanceof SourceError && !/Fictional/.test(e.message));
      assert.equal(f.reads().filter((r) => !/\bis null\b/i.test(r.sql)).length, 0); // no data batch was read first
    }
  });

  test('more_write_privileges_are_refused_and_roles_too', async () => {
    const bad = [
      "GRANT SELECT, CREATE ON `legacy`.* TO 'a'@'%'",
      "GRANT EXECUTE ON `legacy`.* TO 'a'@'%'",
      "GRANT CREATE ROUTINE, SELECT ON `legacy`.* TO 'a'@'%'",
      "GRANT TRIGGER ON `legacy`.* TO 'a'@'%'",
      "GRANT EVENT ON `legacy`.* TO 'a'@'%'",
      "GRANT INDEX ON `legacy`.* TO 'a'@'%'",
      'GRANT FILE ON *.* TO \'a\'@\'%\'',
      'GRANT SUPER ON *.* TO \'a\'@\'%\'',
      "GRANT `writer`@`%` TO `a`@`%`", // a role: its privileges are not visible here
      "GRANT SELECT ON `legacy`.* TO 'a'@'%' WITH GRANT OPTION",
    ];
    for (const grant of bad) {
      const f = fakeDriver('mysql', people(1), { grants: ["GRANT USAGE ON *.* TO 'a'@'%'", grant] });
      await assert.rejects(openSource('mysql', 'mysql://x', { connect: connectTo(f.driver) }), SourceRefused, grant);
    }
    const ok = fakeDriver('mysql', people(1), { grants: ["GRANT USAGE ON *.* TO 'a'@'%'", "GRANT SELECT, SHOW VIEW ON `legacy`.* TO 'a'@'%'", "GRANT SELECT (`id`, `name`) ON `legacy`.`person` TO 'a'@'%'"] });
    await openSource('mysql', 'mysql://x', { connect: connectTo(ok.driver) });
    const odd = fakeDriver('mysql', people(1), {});
    const q = odd.driver.query;
    odd.driver.query = async (sql, params) => (/^\s*show\s+grants/i.test(sql) ? [{ g: 42 }] : q(sql, params)); // not a string
    await assert.rejects(openSource('mysql', 'mysql://x', { connect: connectTo(odd.driver) }), SourceRefused);
  });

  test('guard_errors_are_wrapped_without_the_url_and_a_missing_driver_is_named', async () => {
    const f = fakeDriver('postgres', people(1));
    const q = f.driver.query;
    f.driver.query = async (sql, params) => {
      if (/^\s*set\s/i.test(sql)) throw new Error('permission denied for postgres://u:secret-pw@db.example.test/legacy');
      return q(sql, params);
    };
    await assert.rejects(openSource('postgres', 'postgres://u:secret-pw@db.example.test/legacy', { connect: connectTo(f.driver) }), (e: unknown) => e instanceof SourceRefused && !/secret-pw|example\.test/.test(e.message));
    assert.equal(f.isClosed(), true);
    const missing = async (): Promise<Driver> => {
      throw new SourceRefused('the "pg" package is not installed');
    };
    await assert.rejects(openSource('postgres', 'x://y', { connect: missing }), (e: unknown) => e instanceof SourceRefused && /not installed/.test(e.message));
  });

  test('option_and_query_bounds', async () => {
    const f = fakeDriver('mysql', people(1));
    for (const queryTimeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 3_600_001]) await assert.rejects(openSource('mysql', 'x://y', { connect: connectTo(f.driver), queryTimeoutMs }), SourceRefused, String(queryTimeoutMs));
    await openSource('mysql', 'x://y', { connect: connectTo(f.driver), queryTimeoutMs: 1 });
    await openSource('mysql', 'x://y', { connect: connectTo(f.driver), queryTimeoutMs: 3_600_000 });
    for (const batchSize of [0, -1, 5001, 1.5, Number.NaN]) await assert.rejects(openSource('mysql', 'x://y', { connect: connectTo(f.driver), batchSize }), SourceRefused, String(batchSize));
    await openSource('mysql', 'x://y', { connect: connectTo(f.driver), batchSize: 1 });
    await openSource('mysql', 'x://y', { connect: connectTo(f.driver), batchSize: 5000 });
    const src = await openSource('mysql', 'x://y', { connect: connectTo(f.driver) });
    assert.throws(() => src.batches({ table: 'a.b.c', columns: ['id'], id: 'id' }), /identifier/);
    await assert.rejects(collect(src.batches({ table: 'person', columns: ['id'], id: 'id', updatedAt: 'updated_at' }, { id: 1 })), SourceError); // a time-ordered query needs a time in its watermark
  });

  test('postgres_compares_the_key_as_a_row_and_mysql_expands_it', async () => {
    const pg = fakeDriver('postgres', people(3));
    const my = fakeDriver('mysql', people(3));
    const q = { table: 'person', columns: ['id', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
    const wm = { id: 1, updatedAt: '2026-01-01T00:00:00.000Z' };
    await collect((await openSource('postgres', 'x://y', { connect: connectTo(pg.driver) })).batches(q, wm));
    await collect((await openSource('mysql', 'x://y', { connect: connectTo(my.driver) })).batches(q, wm));
    assert.match(pg.reads().at(-1)!.sql, /\("updated_at", "id"\) > \(\$1, \$2\)/);
    assert.deepEqual(pg.reads().at(-1)!.params, [wm.updatedAt, 1]);
    assert.match(my.reads().at(-1)!.sql, /`updated_at` > \? OR \(`updated_at` = \? AND `id` > \?\)/);
  });

  test('a_call_that_never_answers_times_out', async () => {
    const hang: Driver = { query: () => new Promise(() => undefined), close: async () => undefined };
    await assert.rejects(openSource('postgres', 'x://y', { connect: connectTo(hang), queryTimeoutMs: 20 }), (e: unknown) => e instanceof SourceRefused && /timed out/.test(e.message));
    const f = fakeDriver('postgres', people(2));
    const q = f.driver.query;
    f.driver.query = (sql, params) => (/\blimit\b/i.test(sql) ? new Promise(() => undefined) : q(sql, params));
    const src = await openSource('postgres', 'x://y', { connect: connectTo(f.driver), queryTimeoutMs: 20 });
    await assert.rejects(collect(src.batches({ table: 'person', columns: ['id'], id: 'id' })), (e: unknown) => e instanceof SourceError && /timed out/.test(e.message));
  });

  test('the_default_drivers_get_utc_text_timestamps_and_the_statement_timeout', async () => {
    const mysqlSeen: { cfg?: Record<string, unknown>; sql: string[] } = { sql: [] };
    const pgSeen: { cfg?: Record<string, unknown>; sql: string[] } = { sql: [] };
    const load = (async (name: string): Promise<unknown> => {
      if (name === 'mysql2/promise') {
        return {
          createConnection: async (cfg: Record<string, unknown>) => {
            mysqlSeen.cfg = cfg;
            return {
              query: async (sql: string) => {
                mysqlSeen.sql.push(sql);
                if (/transaction_read_only/i.test(sql)) return [[{ ro: 1 }]];
                if (/^show grants/i.test(sql)) return [[{ g: "GRANT SELECT ON `legacy`.* TO 'a'@'%'" }]];
                return [[]];
              },
              end: async () => undefined,
            };
          },
        };
      }
      return {
        default: {
          types: { getTypeParser: () => (v: string) => `default:${v}` },
          Client: class {
            constructor(cfg: Record<string, unknown>) {
              pgSeen.cfg = cfg;
            }
            on() {}
            async connect() {}
            async end() {}
            async query(sql: string) {
              pgSeen.sql.push(sql);
              if (/^show transaction_read_only/i.test(sql)) return { rows: [{ transaction_read_only: 'on' }] };
              return { rows: [] };
            }
          },
        },
      };
    }) as <T>(name: string) => Promise<T>;
    await (await openSource('mysql', 'mysql://x', { load, queryTimeoutMs: 12_000 })).close();
    assert.equal(mysqlSeen.cfg!.dateStrings, true);
    assert.ok(mysqlSeen.sql.includes("SET time_zone = '+00:00'"), 'the session reads in UTC');
    assert.ok(mysqlSeen.sql.includes('SET SESSION MAX_EXECUTION_TIME = 12000'), 'the caller timeout reaches the driver');
    await (await openSource('postgres', 'postgres://x', { load, queryTimeoutMs: 12_000 })).close();
    assert.equal(pgSeen.cfg!.statement_timeout, 12_000);
    assert.match(String(pgSeen.cfg!.options), /TimeZone=UTC/, 'the session reads in UTC');
    assert.ok(Number(pgSeen.cfg!.query_timeout) > 12_000);
    const parse = (pgSeen.cfg!.types as { getTypeParser(oid: number): (v: string) => unknown }).getTypeParser;
    assert.equal(parse(1114)('2026-01-01 00:00:00.123456'), '2026-01-01 00:00:00.123456'); // timestamps stay text
    assert.equal(parse(23)('7'), 'default:7'); // everything else keeps the driver's own parsing
  });

  test('a postgres connection the server drops while idle does not crash, and later reads fail with a plain message', async () => {
    let onError: ((e: unknown) => void) | undefined;
    const load = (async () => ({
      default: {
        types: { getTypeParser: () => (v: string) => v },
        Client: class {
          on(event: string, fn: (e: unknown) => void) {
            if (event === 'error') onError = fn;
          }
          async connect() {}
          async end() {}
          async query(sql: string) {
            if (/^show transaction_read_only/i.test(sql)) return { rows: [{ transaction_read_only: 'on' }] };
            return { rows: [] };
          }
        },
      },
    })) as <T>(name: string) => Promise<T>;
    const src = await openSource('postgres', 'postgres://u:secret-pw@db.example.test/legacy', { load });
    assert.ok(onError, 'an error listener is registered before connecting');
    assert.doesNotThrow(() => onError!(Object.assign(new Error('terminating connection at postgres://u:secret-pw@db.example.test'), { code: '57P01' })));
    await assert.rejects(
      collect(src.batches({ table: 'person', columns: ['id'], id: 'id' })),
      (e: unknown) => e instanceof SourceError && /failed \(connection_lost\)/.test(e.message) && !/secret-pw|db\.example|terminating/.test(e.message),
    );
    await src.close();
  });

  test('process_and_lock_tables_are_not_read_only_enough', async () => {
    for (const grant of ["GRANT PROCESS ON *.* TO 'a'@'%'", "GRANT LOCK TABLES ON `legacy`.* TO 'a'@'%'"]) {
      const f = fakeDriver('mysql', people(1), { grants: ["GRANT SELECT ON `legacy`.* TO 'a'@'%'", grant] });
      await assert.rejects(openSource('mysql', 'mysql://x', { connect: connectTo(f.driver) }), SourceRefused, grant);
    }
  });

  describe('mysql read-only flag on an older MariaDB (tx_read_only)', () => {
    const unknownVar = () => Object.assign(new Error("Unknown system variable 'transaction_read_only'"), { errno: 1193, code: 'ER_UNKNOWN_SYSTEM_VARIABLE' });
    /** A MariaDB-shaped driver: `transaction_read_only` answers with `first`, `tx_read_only` with `second`; a function throws, a value is returned as `ro`. */
    const maria = (first: (() => Error) | unknown, second: (() => Error) | unknown) => {
      const f = fakeDriver('mysql', people(2));
      const q = f.driver.query;
      const answer = (a: unknown): Row[] => {
        if (typeof a === 'function') throw (a as () => Error)();
        return [{ ro: a }];
      };
      f.driver.query = async (sql, params) => {
        if (/@@session\.transaction_read_only/i.test(sql)) return (f.log.push({ sql, params: [] }), answer(first));
        if (/@@session\.tx_read_only/i.test(sql)) return (f.log.push({ sql, params: [] }), answer(second));
        return q(sql, params);
      };
      return f;
    };
    const open = (f: ReturnType<typeof fakeDriver>) => openSource('mysql', 'mysql://u:secret-pw@db.example.test/legacy', { connect: connectTo(f.driver) });

    test('errno 1193 on transaction_read_only falls back to tx_read_only = 1, and the session is still set read-only', async () => {
      for (const err of [unknownVar, () => Object.assign(new Error('x'), { errno: 1193 }), () => Object.assign(new Error('x'), { code: 'ER_UNKNOWN_SYSTEM_VARIABLE' })]) {
        const f = maria(err, 1);
        const src = await open(f);
        const rows = (await collect(src.batches({ table: 'person', columns: ['id'], id: 'id' }))).flat();
        assert.equal(rows.length, 2);
        const sqls = f.log.map((l) => l.sql);
        assert.ok(sqls.some((s) => /^SET SESSION TRANSACTION READ ONLY$/i.test(s.trim())));
        assert.ok(sqls.some((s) => /@@session\.tx_read_only/i.test(s)));
        await src.close();
      }
      for (const v of ['1', true]) await (await open(maria(unknownVar, v))).close();
    });

    test('the first variable answering 1 is enough: tx_read_only is never asked', async () => {
      const f = maria(1, () => new Error('never asked'));
      await (await open(f)).close();
      assert.ok(!f.log.some((l) => /tx_read_only/i.test(l.sql)));
      await (await open(maria('1', () => new Error('never asked')))).close();
    });

    test('fails closed: another error, both unknown, a writable flag, or a value that is not 0 or 1', async () => {
      const refused = (e: unknown) => e instanceof SourceRefused && !/secret-pw|db\.example\.test/.test(e.message);
      const other = () => Object.assign(new Error('access denied mysql://u:secret-pw@db.example.test'), { errno: 1227, code: 'ER_SPECIFIC_ACCESS_DENIED_ERROR' });
      const cases: [unknown, unknown, string][] = [
        [other, 1, 'another error is not a reason to ask the old name'],
        [unknownVar, unknownVar, 'both unknown'],
        [unknownVar, other, 'the fallback fails'],
        [unknownVar, 0, 'tx_read_only says writable'],
        [unknownVar, 2, 'tx_read_only 2'],
        [unknownVar, 'abc', "tx_read_only 'abc'"],
        [unknownVar, null, 'tx_read_only null'],
        [unknownVar, '01', "tx_read_only '01' (only exactly 0 or 1)"],
        [unknownVar, ' 1', "tx_read_only ' 1'"],
        [unknownVar, [1], 'tx_read_only [1]'],
        [2, 1, 'transaction_read_only 2'],
        ['abc', 1, "transaction_read_only 'abc'"],
        [undefined, 1, 'no value'],
      ];
      for (const [first, second, why] of cases) {
        const f = maria(first, second);
        await assert.rejects(open(f), refused, why);
        assert.equal(f.reads().length, 0, why);
        assert.equal(f.isClosed(), true, why);
      }
      const other1 = maria(other, 1);
      await assert.rejects(open(other1), SourceRefused);
      assert.ok(!other1.log.some((l) => /tx_read_only/i.test(l.sql)), 'tx_read_only is asked only on errno 1193');
    });
  });

  test('a_missing_driver_package_is_its_own_refusal_with_the_package_name', async () => {
    // mysql2 is not installed where these tests run: the default loader names it
    let installed = true;
    try {
      await import('mysql2/promise' as string);
    } catch {
      installed = false;
    }
    if (!installed) {
      await assert.rejects(openSource('mysql', 'mysql://u:secret-pw@db.example.test/legacy'), (e: unknown) => e instanceof SourceRefused && e.code === 'driver_missing' && e.driver === 'mysql2/promise' && !/secret-pw|db\.example\.test/.test(e.message));
    }
    await assert.rejects(loadDriver('no-such-driver-package-4711'), (e: unknown) => e instanceof SourceRefused && e.code === 'driver_missing' && e.driver === undefined);
    // another refusal carries no driver code
    const f = fakeDriver('mysql', people(1), { setIgnored: true });
    await assert.rejects(openSource('mysql', 'x://y', { connect: connectTo(f.driver) }), (e: unknown) => e instanceof SourceRefused && e.code === undefined && e.driver === undefined);
  });
});
