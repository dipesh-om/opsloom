// Pure helpers for scripts/db.mjs: target checks, purge-live argument checks and the per-schema wipe plan
// (the plan and dropSchema serve only the legacy Supabase wipe, scripts/lib/db/legacy.mjs).

export function quoteIdent(s) {
  return `"${String(s).replace(/"/g, '""')}"`;
}

// Ports no wipe may use: 6543 is the transaction pooler (session state such as the replica role does not
// survive between statements there), 8000 is the API gateway. 5432 is the live box's session port: purge-live
// may use it (with the exact confirm string), reset never.
const NEVER_PORTS = new Set(['6543', '8000']);
const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];

export function parseTarget(url) {
  const u = new URL(url);
  // ?host=/?port= would override the authority the guards check
  if (u.search) throw new Error('refusing a connection URL with query parameters');
  // pg falls back to PGPORT (not 5432) when the URL has no port, so a guard that assumed 5432 could be wrong
  if (!u.hostname || !u.port) throw new Error('refusing a connection URL without an explicit host and port');
  return { host: u.hostname, port: u.port, db: decodeURIComponent(u.pathname.replace(/^\//, '')) };
}

const show = (t) => `${t.db}@${t.host}:${t.port}`;

// The target is DB_URL. The legacy wipe (scripts/lib/db/legacy.mjs) also names an admin URL: it must be the same database.
function checkAgree(dbUrl, adminUrl) {
  const d = parseTarget(dbUrl);
  const a = adminUrl ? parseTarget(adminUrl) : d;
  if (d.host !== a.host || d.port !== a.port || d.db !== a.db) {
    throw new Error(`DB_URL (${show(d)}) and the admin URL (${show(a)}) point at different databases; refusing`);
  }
  if (NEVER_PORTS.has(a.port)) throw new Error(`refusing port ${a.port} (pooler/gateway, not a direct session connection)`);
  return a;
}

// `reset` is local development only: CLI dev stack ports (55322, 54322, per-track 574xx ...), never 5432.
export function checkResetTarget({ dbUrl, adminUrl }) {
  const t = checkAgree(dbUrl, adminUrl);
  if (!LOCAL_HOSTS.includes(t.host)) throw new Error(`refusing to reset non-local database ${show(t)}`);
  if (t.port === '5432') throw new Error(`refusing to reset ${show(t)}: port 5432 is the live database port (use purge-live)`);
  return t;
}

// purge-live: any host, 5432 allowed (the live session port).
export function checkPurgeTarget({ dbUrl, adminUrl }) {
  return checkAgree(dbUrl, adminUrl);
}

export function parsePurgeArgs(argv) {
  const args = argv.slice(1); // argv[0] is the command
  let confirm = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--confirm') confirm = args[++i] ?? null;
    else throw new Error(`unknown argument ${args[i]}`);
  }
  if (!confirm) throw new Error('purge-live needs --confirm <db>@<host>:<port>');
  return { confirm };
}

// `confirm` must be exactly `<db>@<host>:<port>` and match the target actually wiped.
export function checkPurgeConfirm({ confirm, dbName, host, port, tty, env }) {
  const parts = confirm.split('@');
  const hp = parts.length === 2 ? parts[1] : '';
  const i = hp.lastIndexOf(':');
  if (parts.length !== 2 || !parts[0] || i <= 0 || i === hp.length - 1) {
    throw new Error(`--confirm must be exactly <db>@<host>:<port> (one @); got ${confirm}`);
  }
  if (parts[0] !== dbName || hp.slice(0, i) !== host || hp.slice(i + 1) !== String(port)) {
    throw new Error(`--confirm ${confirm} does not match the target ${dbName}@${host}:${port}; refusing`);
  }
  if (!tty && env.PURGE_LIVE_YES !== '1') {
    throw new Error('purge-live needs an interactive TTY or PURGE_LIVE_YES=1; refusing');
  }
}

// One statement (and one transaction) per data_ schema, so the lock table only ever holds one schema's objects.
export function wipePlan(schemas) {
  return schemas.map((schema) => ({ schema, sql: `drop schema if exists ${quoteIdent(schema)} cascade` }));
}

// Drops one data_ schema in its own transaction (`a` is any pg-like client). A schema holding more objects than
// the lock table can take (53200, "out of shared memory") falls back to dropping its tables one transaction at
// a time, then the schema. LIMITATION: the fallback lists only top-level tables (relkind r/p); a partitioned
// table's partitions are dropped with their parent, but a single table whose own drop needs more locks than the
// lock table holds (e.g. one with thousands of partitions) still fails with 53200 and needs a larger
// max_locks_per_transaction. `set local` keeps the replica role per-transaction (pooler-safe).
export async function dropSchema(a, { schema, sql }) {
  const tx = async (stmt) => {
    await a.query('begin');
    try {
      await a.query('set local session_replication_role = replica');
      await a.query(stmt);
      await a.query('commit');
    } catch (e) {
      await a.query('rollback').catch(() => {});
      throw e;
    }
  };
  try {
    await tx(sql);
    return 'schema';
  } catch (e) {
    if (e.code !== '53200') throw e;
  }
  const { rows } = await a.query(
    `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind in ('r','p') order by c.relname`,
    [schema],
  );
  for (const t of rows) await tx(`drop table if exists ${quoteIdent(schema)}.${quoteIdent(t.relname)} cascade`);
  await tx(sql);
  return 'tables';
}

// Versions already recorded whose stored text (db.mjs stores [file text]) differs from the file now. A row written by
// another tool (null, or split into several statements) cannot be compared and is skipped.
export function migrationDrift(applied, files) {
  const byVersion = new Map(applied.map((r) => [r.version, r.statements]));
  return files
    .filter((f) => {
      const st = byVersion.get(f.version);
      return Array.isArray(st) && st.length === 1 && st[0] !== f.sql;
    })
    .map((f) => f.version);
}

/**
 * A migration that names wb_role_admin (0001_init) needs the role db/bootstrap.sql creates. Returns the refusal text when the
 * migration `m` ({version, name}) mentions it and `hasRole(name)` (async) says it is missing, else null.
 */
export async function missingRoleProblem(m, sql, hasRole, role = 'wb_role_admin') {
  if (!sql.includes(role) || (await hasRole(role))) return null;
  return `migration ${m.version}_${m.name} needs the role ${role}, which this database's bootstrap did not create. As the postgres superuser, apply the role part of db/bootstrap.sql (everything before "-- Schemas"; psql -v wb_owner_password=x -v wb_service_password=x -v wb_auth_password=x; existing roles keep their passwords), then run migrate again. A new database gets the role from \`db.mjs baseline\`.`;
}
