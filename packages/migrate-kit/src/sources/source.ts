import { mysqlDialect } from './mysql.ts';
import { postgresDialect } from './postgres.ts';
import { checkStepSql } from './step-sql.ts';

// A legacy database, read-only. The kit never writes to a source: before the first read the session is set read-only, the account
// is checked for write privileges, and either problem stops the run with `SourceRefused`. Nothing here logs or repeats a row value
// or the connection url (it carries the password).

export const BATCH_SIZE = 5000;
const QUERY_TIMEOUT_MS = 300_000;
const QUERY_TIMEOUT_MAX_MS = 3_600_000; // an hour

export type Row = Record<string, unknown>;

/** The few things the kit needs from a database connection; the real drivers are adapted to it, tests pass a fake. */
export interface Driver {
  query(sql: string, params?: unknown[]): Promise<Row[]>;
  close(): Promise<void>;
}

/** The driver packages the kit loads by name; only these names are ever reported (as `SourceRefused.driver`). */
const DRIVER_PACKAGES: readonly string[] = ['mysql2/promise', 'pg'];

/** The source is not provably read-only (or could not be reached). Nothing was read. */
export class SourceRefused extends Error {
  /** `driver_missing` when the driver package is not installed (a setup problem, not a refusal by the database); otherwise unset */
  code?: 'driver_missing';
  /** with `driver_missing`: the package that is missing, `mysql2/promise` or `pg` (a fixed name, never anything from the config) */
  driver?: string;
  constructor(message: string) {
    super(message);
    this.name = 'SourceRefused';
  }
}

/** A read failed. The message names the table and a short error code, never driver text (it can echo values). */
export class SourceError extends Error {
  /** a short code for the failures a caller may act on (`null_id`, `duplicate_id`) */
  code?: string;
  constructor(message: string) {
    super(message);
    this.name = 'SourceError';
  }
}

const coded = (message: string, code: string): SourceError => Object.assign(new SourceError(message), { code });

export type SourceKind = 'mysql' | 'postgres';

/** A keyset read of a table or of a step sql: exactly one of the two (also checked at run time, for plain JavaScript callers). */
export type KeysetQuery = KeysetQueryShape & ({ table: string; sql?: never } | { sql: string; table?: never });

interface KeysetQueryShape {
  /** `table` or `schema.table` (a plain read); leave it out when `sql` is given */
  table?: string;
  /**
   * Instead of a table: one SELECT or WITH statement (a join, a group by), read as a derived table with the same keyset paging. It is checked
   * (`checkStepSql`: one read statement, no comment, no placeholder, and calls only to the listed functions of `STEP_SQL_FUNCTIONS`, never a
   * schema-qualified call; any other call is refused as `function_not_allowed`) and runs only in the read-only session (on Postgres, each read also in
   * its own `BEGIN READ ONLY` transaction, rolled back). It must return every one of `columns`, `id` and `updatedAt` among them, and `id`
   * must be set and unique on every row (checked before the first batch; `SourceError.code` is `null_id` or `duplicate_id`).
   *
   * Fixed values (a status, a pattern) are written into the text as literals: `?` and `$n` placeholders, comments and a trailing `;` are
   * refused by design, since the kit binds its own keyset values around the statement. A `?` is refused even inside a quoted string or a
   * quoted name (mysql2 leaves a quoted `?` alone, but one rule for every driver, as with Postgres `$n`, leaves no surprise from a driver that
   * substitutes there), so a regexp writes `{0,1}`, not `?`. A backslash is accepted only inside a quoted string
   * (and not before that string's own closing quote), and `E'...'` / `U&'...'` strings are refused, because MySQL and Postgres read those differently.
   *
   * The function allowlist covers only `name(` call syntax. Postgres field notation `(x).name` also calls a function; it is covered by the deny
   * list of functions with an effect (checked bare and in every quoted name) and by the read-only source role and transaction. Outside quotes,
   * a character that is not ASCII, a name that starts with a digit, `@` and `:=` are refused (`non_ascii`, `bad_name`, `variable`).
   * Refused today, though harmless: `COUNT(*) FILTER (...)`, a `(VALUES ...)` table, `CHAR()`, `JSON_EXTRACT`, `JSON_VALUE` and `NOW()`.
   *
   * Limit of the read-only walls: a function the database owner created as SECURITY DEFINER that writes through `dblink_exec` with the
   * owner's credentials still writes, because dblink opens a new connection that is not read-only. Neither the step author nor the kit can
   * stop it, so the source account and its schema must not hold such functions.
   *
   * Cost: each read of a step sql runs the statement more than once. The id checks read it before the first batch, and on Postgres every
   * read adds three round trips (BEGIN, SHOW, ROLLBACK). Allow for it when timing a heavy join.
   */
  sql?: string;
  /** the columns to read: plain names, and for `sql` the names the statement returns */
  columns: string[];
  /** the unique key column */
  id: string;
  /** a NOT NULL change-time column: batches are ordered by `(updatedAt, id)`; without it by `(id)` */
  updatedAt?: string;
  /** only rows whose `column` is at or after `value` (the database's own timestamp text, bound as a parameter); every batch carries it */
  since?: { column: string; value: string };
}

/** Where a read stopped: the key of the last row seen. Plain JSON, safe to keep in a checkpoint. */
export interface Watermark {
  id: string | number;
  updatedAt?: string | number;
}

export interface Source {
  /** Keyset batches (at most `batchSize` rows each, 5000 by default), each row exactly once, in key order, after `after` if given. */
  batches(query: KeysetQuery, after?: Watermark): AsyncIterable<Row[]>;
  /** The watermark to checkpoint after `row` (a row of this query). */
  watermark(query: KeysetQuery, row: Row): Watermark;
  close(): Promise<void>;
}

export interface OpenSourceOptions {
  /** tests only: how to reach the database (default: the `mysql2` or `pg` package, when installed) */
  connect?: (url: string) => Promise<Driver>;
  batchSize?: number;
  /** how long one statement may take before the read is abandoned (default 5 minutes) */
  queryTimeoutMs?: number;
  /** tests only: loads a driver package by name (default: `import(name)`) */
  load?: <T>(name: string) => Promise<T>;
}

/** What differs between the databases. */
export interface Dialect {
  /** Sets the session read-only and checks the account. Throws `SourceRefused` unless the source is provably read-only. */
  guard(db: Driver): Promise<void>;
  quote(identifier: string): string;
  /** the alias of a derived table (`AS q` where the database wants the AS, `q` in MySQL's habit): always spelled the same way, quoted */
  derivedAlias(name: string): string;
  placeholder(n: number): string;
  /**
   * Run each read of a step sql in its own read-only transaction (`BEGIN READ ONLY`), checking the flag inside it. The session default alone can be
   * switched off by a function inside the sql; a transaction that has begun read-only cannot be switched. Postgres; MySQL's guard is not affected.
   */
  readTransaction?: boolean;
  /** compare `(updated_at, id) > (a, b)` as one row comparison (Postgres) instead of the expanded OR form (MySQL, which indexes that better) */
  rowCompare: boolean;
  connect(url: string, o: ConnectOptions): Promise<Driver>;
}

export interface ConnectOptions {
  /** the statement timeout to set on the connection itself (the kit also enforces it from outside) */
  queryTimeoutMs: number;
  load: <T>(name: string) => Promise<T>;
}

const DIALECTS: Record<SourceKind, Dialect> = { mysql: mysqlDialect, postgres: postgresDialect };
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export async function openSource(kind: SourceKind, url: string, opts: OpenSourceOptions = {}): Promise<Source> {
  const dialect = (DIALECTS as Record<string, Dialect | undefined>)[kind];
  if (dialect === undefined) throw new SourceRefused('unknown source kind');
  const size = opts.batchSize ?? BATCH_SIZE;
  if (!Number.isInteger(size) || size < 1 || size > BATCH_SIZE) throw new SourceRefused(`batchSize must be 1..${BATCH_SIZE}`);
  const timeoutMs = opts.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > QUERY_TIMEOUT_MAX_MS) throw new SourceRefused(`queryTimeoutMs must be a whole number of 1..${QUERY_TIMEOUT_MAX_MS} milliseconds`);

  let raw: Driver;
  try {
    raw = await (opts.connect ?? ((u: string) => dialect.connect(u, { queryTimeoutMs: timeoutMs, load: opts.load ?? loadDriver })))(url);
  } catch (e) {
    if (e instanceof SourceRefused) throw e; // our own message, e.g. the driver package is not installed
    throw new SourceRefused('could not connect to the source'); // the driver's message can carry the url
  }
  const db: Driver = { query: (sql, params) => withTimeout(raw.query(sql, params), timeoutMs), close: () => raw.close() };
  try {
    await dialect.guard(db);
  } catch (e) {
    await db.close().catch(() => undefined);
    if (e instanceof TimedOut) throw new SourceRefused('the source timed out while checking that it is read-only');
    throw e instanceof SourceRefused ? e : new SourceRefused('could not verify that the source is read-only');
  }

  const ident = (name: string): string => {
    if (!IDENT.test(name)) throw new TypeError('invalid identifier in a source query');
    return dialect.quote(name);
  };
  const tableRef = (t: string): string => {
    const parts = t.split('.');
    if (parts.length > 2) throw new TypeError('invalid identifier in a source query');
    return parts.map(ident).join('.');
  };
  const scalar = (v: unknown): string | number => {
    // Timestamps must arrive as the database's own text (the default drivers are set up that way): a Date has lost microseconds and
    // the zone of a zone-less column, so a watermark made from it would repeat or skip rows.
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'string' || typeof v === 'number') return v;
    throw new SourceError('a key column holds a value that cannot be a watermark (timestamps must be read as text)');
  };

  const run = async (sql: string, params: unknown[], table: string, readTx = false): Promise<Row[]> => {
    try {
      if (!(readTx && dialect.readTransaction === true)) return await db.query(sql, params);
      await db.query('BEGIN READ ONLY');
      try {
        const flag = await db.query('SHOW transaction_read_only');
        if (Object.values(flag[0] ?? {})[0] !== 'on') throw new SourceRefused('the source transaction is not read-only');
        return await db.query(sql, params);
      } finally {
        await db.query('ROLLBACK').catch(() => undefined); // nothing was written; rolled back, never committed
      }
    } catch (e) {
      if (e instanceof SourceRefused) throw e;
      if (e instanceof TimedOut) throw new SourceError(`reading ${table} timed out`);
      const code = (e as { code?: unknown } | null)?.code;
      if (code === 'ER_DUP_FIELDNAME' || code === '42701' || code === '42702') throw new SourceError(`${table} returns the same column name twice`);
      if (code === 'ER_BAD_FIELD_ERROR' || code === '42703') throw new SourceError(`${table} does not return all of its columns (id and updatedAt included)`);
      throw new SourceError(`reading ${table} failed${typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? ` (${code})` : ''}`);
    }
  };

  const source: Source = {
    watermark(q, row) {
      const wm: Watermark = { id: scalar(row[q.id]) };
      if (q.updatedAt !== undefined) wm.updatedAt = scalar(row[q.updatedAt]);
      return wm;
    },

    batches(q, after) {
      // validated now, not on the first read, so a bad query fails where it is written
      const cols = q.columns.map(ident).join(', ');
      if ((q.table === undefined) === (q.sql === undefined)) throw new TypeError('a source query has a table or a sql, not both and not neither');
      const label = q.table ?? 'the step sql';
      const table = q.sql === undefined ? tableRef(q.table!) : `(${checkStepSql(q.sql)}) ${dialect.derivedAlias('q')}`;
      const id = ident(q.id);
      const upd = q.updatedAt === undefined ? undefined : ident(q.updatedAt);
      const order = upd === undefined ? id : `${upd}, ${id}`;
      if (q.since !== undefined && (typeof q.since.value !== 'string' || q.since.value === '')) throw new TypeError('since needs a timestamp text');
      const sinceCol = q.since === undefined ? undefined : ident(q.since.column);
      const stepSql = q.sql !== undefined;
      return (async function* () {
        if (stepSql) {
          // once, before any batch: a row with no id, or two rows with one id, would be lost between pages without a sound
          const noId = await run(`SELECT 1 AS x FROM ${table} WHERE ${id} IS NULL LIMIT 1`, [], label, true);
          if (noId.length > 0) throw coded(`${label} has a row with no ${q.id}; ${q.id} must be set on every row`, 'null_id');
          const twice = await run(`SELECT 1 AS x FROM ${table} GROUP BY ${id} HAVING COUNT(*) > 1 LIMIT 1`, [], label, true);
          if (twice.length > 0) throw coded(`${label} returns the same ${q.id} on more than one row; ${q.id} must be unique`, 'duplicate_id');
        }
        if (upd !== undefined) {
          // once, before any batch: `updated_at > x` never matches NULL, so such a row would be skipped without a sound
          const nulls = await run(`SELECT 1 AS x FROM ${table} WHERE ${upd} IS NULL LIMIT 1`, [], label, stepSql);
          if (nulls.length > 0) throw new SourceError(`${label} has a row with no ${q.updatedAt}; it cannot be read by change time`);
        }
        let wm = after;
        for (;;) {
          const params: unknown[] = [];
          let where = '';
          const conds: string[] = [];
          if (sinceCol !== undefined) {
            params.push(q.since!.value);
            conds.push(`${sinceCol} >= ${dialect.placeholder(1)}`);
          }
          const n0 = params.length;
          if (wm !== undefined) {
            if (upd === undefined) {
              params.push(wm.id);
              conds.push(`${id} > ${dialect.placeholder(n0 + 1)}`);
            } else {
              if (wm.updatedAt === undefined) throw new SourceError('the watermark has no updatedAt for a query ordered by it');
              if (dialect.rowCompare) {
                params.push(wm.updatedAt, wm.id);
                conds.push(`(${upd}, ${id}) > (${dialect.placeholder(n0 + 1)}, ${dialect.placeholder(n0 + 2)})`);
              } else {
                params.push(wm.updatedAt, wm.updatedAt, wm.id);
                conds.push(`(${upd} > ${dialect.placeholder(n0 + 1)} OR (${upd} = ${dialect.placeholder(n0 + 2)} AND ${id} > ${dialect.placeholder(n0 + 3)}))`);
              }
            }
          }
          if (conds.length > 0) where = ` WHERE ${conds.join(' AND ')}`;
          const rows = await run(`SELECT ${cols} FROM ${table}${where} ORDER BY ${order} LIMIT ${size}`, params, label, stepSql);
          if (rows.length === 0) return;
          if (q.sql !== undefined && q.columns.some((c) => !(c in rows[0]!))) throw new SourceError(`${label} does not return all of its columns (id and updatedAt included)`);
          if (q.updatedAt !== undefined && rows.some((r) => r[q.updatedAt!] === null || r[q.updatedAt!] === undefined)) {
            throw new SourceError(`${label} has a row with no ${q.updatedAt}; it cannot be read by change time`);
          }
          yield rows;
          if (rows.length < size) return;
          wm = source.watermark(q, rows[rows.length - 1]!);
        }
      })();
    },

    async close() {
      await db.close();
    },
  };
  return source;
}

class TimedOut extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new TimedOut()), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * Loads a database driver package by name; if it is not installed, says so: a `SourceRefused` with `code` `driver_missing` (and `driver`, the
 * package name), which the runner and the CLI report as `driver_missing`, not as a refusal by the source or "could not connect".
 */
export async function loadDriver<T>(name: string): Promise<T> {
  try {
    return (await import(name)) as T;
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === 'ERR_MODULE_NOT_FOUND') {
      const missing = new SourceRefused(`the "${name}" package is not installed; install it where the kit runs`);
      missing.code = 'driver_missing';
      if (DRIVER_PACKAGES.includes(name)) missing.driver = name;
      throw missing;
    }
    throw e;
  }
}
