import { SourceRefused, type Dialect, type Row } from './source.ts';

// Every user table or view the session could write to; the guard refuses if there is even one.
const WRITABLE = `SELECT format('%I.%I', n.nspname, c.relname) AS t
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
  AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE') OR has_table_privilege(c.oid, 'DELETE'))`;

export const postgresDialect: Dialect = {
  async guard(db) {
    await db.query('SET default_transaction_read_only = on');
    const flag = await db.query('SHOW transaction_read_only');
    if (Object.values(flag[0] ?? {})[0] !== 'on') throw new SourceRefused('the source session is still writable after SET default_transaction_read_only');
    const writable: Row[] = await db.query(WRITABLE);
    if (writable.length > 0) throw new SourceRefused(`the source account can write to ${writable.length} table(s) (INSERT, UPDATE or DELETE); give the kit a read-only account`);
  },
  quote: (name) => `"${name}"`,
  derivedAlias: (name) => `AS "${name}"`,
  placeholder: (n) => `$${n}`,
  readTransaction: true,
  rowCompare: true, // needs an index on (updated_at, id) to be fast
  async connect(url, o) {
    const mod = await o.load<{ default: { Client: new (cfg: object) => { connect(): Promise<void>; query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>; end(): Promise<void>; on(event: 'error', fn: (e: unknown) => void): unknown }; types: { getTypeParser(oid: number, format?: string): (v: string) => unknown } } }>('pg');
    // timestamps stay text (the watermark must keep microseconds and the zone): date, timestamp and timestamptz skip the Date parser
    const TEXT = new Set([1082, 1114, 1184]);
    const pgTypes = mod.default.types;
    const types = { getTypeParser: (oid: number, format?: string) => (TEXT.has(oid) ? (v: string) => v : pgTypes.getTypeParser(oid, format)) };
    const client = new mod.default.Client({ connectionString: url, connectionTimeoutMillis: 10_000, options: '-c TimeZone=UTC', statement_timeout: o.queryTimeoutMs, query_timeout: o.queryTimeoutMs + 10_000, types });
    // A connection the server drops while idle is reported as an 'error' event; with no listener Node would crash. The handler only
    // records it (no throw, no driver text, no url), and every later query rejects with a plain code that the source turns into its own message.
    let lost = false;
    client.on('error', () => {
      lost = true;
    });
    await client.connect();
    return {
      async query(sql, params) {
        if (lost) throw Object.assign(new Error('the source connection was lost'), { code: 'connection_lost' });
        return (await client.query(sql, params)).rows;
      },
      close: () => client.end(),
    };
  },
};
