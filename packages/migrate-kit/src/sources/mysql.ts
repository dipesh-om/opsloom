import { SourceRefused, type Dialect, type Driver, type Row } from './source.ts';

// The only privileges a source account may hold. Anything else (a write, schema, routine, trigger, file or admin privilege, or a
// role whose privileges are not visible here) is refused: an allowlist fails closed on privileges added in later versions.
const READ_PRIVILEGES = new Set(['SELECT', 'USAGE', 'SHOW VIEW', 'SHOW DATABASES', 'REPLICATION CLIENT']);

function readOnlyGrant(line: string): boolean {
  if (/\bWITH\s+GRANT\s+OPTION\s*$/i.test(line)) return false;
  const m = /^\s*GRANT\s+(.+?)\s+ON\s+/is.exec(line); // a role grant (`GRANT role TO user`) has no ON
  if (m === null) return false;
  const privileges = m[1]!.replace(/\([^)]*\)/g, '').split(',').map((p) => p.trim().replace(/\s+/g, ' ').toUpperCase());
  return privileges.every((p) => READ_PRIVILEGES.has(p));
}

/** errno 1193: the variable does not exist on this server */
const unknownVariable = (e: unknown): boolean => {
  const err = e as { errno?: unknown; code?: unknown } | null;
  return err?.errno === 1193 || err?.code === 'ER_UNKNOWN_SYSTEM_VARIABLE';
};

/**
 * The session's read-only flag. MySQL 5.7.20+ and MariaDB 11.1+ name it `transaction_read_only`, older MariaDB only `tx_read_only`: the second
 * is asked only when the first is unknown (errno 1193). Any other error, both unknown, or a value that is not 0 or 1 is a refusal.
 */
async function readOnlyFlag(db: Driver): Promise<boolean> {
  let rows: Row[];
  try {
    rows = await db.query('SELECT @@session.transaction_read_only AS ro');
  } catch (e) {
    if (!unknownVariable(e)) throw new SourceRefused('could not read the source session read-only flag');
    try {
      rows = await db.query('SELECT @@session.tx_read_only AS ro');
    } catch {
      throw new SourceRefused('could not read the source session read-only flag');
    }
  }
  const v = rows[0]?.ro;
  if (v === 1 || v === '1' || v === 1n || v === true) return true;
  if (v === 0 || v === '0' || v === 0n || v === false) return false;
  throw new SourceRefused('the source session read-only flag has an unexpected value');
}

export const mysqlDialect: Dialect = {
  async guard(db) {
    await db.query('SET SESSION TRANSACTION READ ONLY');
    if (!(await readOnlyFlag(db))) throw new SourceRefused('the source session is still writable after SET SESSION TRANSACTION READ ONLY');
    const grants: Row[] = await db.query('SHOW GRANTS');
    const lines = grants.map((r) => Object.values(r)[0]);
    if (lines.length === 0 || lines.some((l) => typeof l !== 'string')) throw new SourceRefused('could not read the source account grants');
    if (!(lines as string[]).every(readOnlyGrant)) throw new SourceRefused('the source account holds more than read privileges (or a role); give the kit a read-only account');
  },
  quote: (name) => `\`${name}\``,
  derivedAlias: (name) => `AS \`${name}\``,
  placeholder: () => '?',
  rowCompare: false, // the expanded form uses an index on (updated_at, id) better in MySQL
  async connect(url, o) {
    const mod = await o.load<{ createConnection(cfg: object): Promise<{ query(sql: string, params?: unknown[]): Promise<[unknown]>; end(): Promise<void> }> }>('mysql2/promise');
    // dateStrings: DATE, DATETIME and TIMESTAMP stay text, so a watermark keeps microseconds and is not shifted by this machine's zone
    const conn = await mod.createConnection({ uri: url, dateStrings: true, connectTimeout: 10_000 });
    await conn.query("SET time_zone = '+00:00'"); // TIMESTAMP columns are read in UTC, whatever the server's zone
    await conn.query(`SET SESSION MAX_EXECUTION_TIME = ${Math.floor(o.queryTimeoutMs)}`).catch(() => undefined); // a cap on each SELECT (MySQL 5.7.8+; MariaDB uses another variable)
    return {
      async query(sql, params) {
        const [rows] = await conn.query(sql, params);
        return Array.isArray(rows) ? (rows as Row[]) : [];
      },
      close: () => conn.end(),
    };
  },
};
