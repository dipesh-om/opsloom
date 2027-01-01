// Pure decisions of `stack.mjs up --tier` (design §4, Restore). The docker/pg_restore work lives in stack.mjs.
import { URL_COLUMNS } from './url-columns.mjs';
const KEY = /^[0-9a-f]{64}$/;

/**
 * What `up --tier` does for the key the checkout wants. Only the wanted key is ever restored: any other available key is stale
 * (code changed since it was built) and is ignored, even when it is the only one. `locked` is whether a builder holds the tier lock.
 * @returns {{action: 'restore'|'wait'|'build'|'none', key: string|null}}
 */
export function planRestore({ tier, wantKey, available, locked }) {
  if (tier === 't0') return { action: 'none', key: null };
  if (tier !== 't1' && tier !== 't2') throw new Error(`planRestore: tier must be t0, t1 or t2, got ${tier}`);
  if (!KEY.test(wantKey ?? '')) throw new Error('planRestore: wantKey must be 64 lowercase hex characters');
  if (!Array.isArray(available) || typeof locked !== 'boolean') throw new Error('planRestore: available must be an array and locked a boolean');
  if (available.includes(wantKey)) return { action: 'restore', key: wantKey };
  // the restorer then runs `snapshot.mjs build`, which takes the lock, so concurrent callers produce one build
  return { action: locked ? 'wait' : 'build', key: wantKey };
}

/** A row count as a canonical integer string: pg returns count(*) as a bigint string, a JSON manifest holds a number. */
function norm(v, where) {
  if (v === undefined) return undefined;
  if (typeof v === 'number' ? Number.isInteger(v) && v >= 0 : typeof v === 'string' && /^\d+$/.test(v)) return String(BigInt(v));
  throw new Error(`verifyCounts: ${where} is not a row count: ${String(v)}`);
}

/** Differences between the manifest's row counts and the restored database's, as lines; empty when they match. */
export function verifyCounts(manifestCounts, restoredCounts) {
  for (const [n, c] of [['manifest', manifestCounts], ['restored', restoredCounts]]) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`verifyCounts: ${n} counts missing`);
  }
  const out = [];
  for (const t of [...new Set([...Object.keys(manifestCounts), ...Object.keys(restoredCounts)])].sort()) {
    const a = norm(manifestCounts[t], `manifest ${t}`);
    const b = norm(restoredCounts[t], `restored ${t}`);
    if (a !== b) out.push(`${t}: manifest ${a ?? 'missing'}, restored ${b ?? 'missing'}`);
  }
  return out;
}

const TIER = /^t[12]$/;
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** SQL that marks a stack as restored from a snapshot: the e2e tier gate reads `wb_stack.snapshot`, `up` reads `wb_stack.loaded`. */
export function markerSql(tier, key) {
  if (!TIER.test(tier ?? '')) throw new Error(`markerSql: tier must be t1 or t2, got ${tier}`);
  if (!KEY.test(key ?? '')) throw new Error('markerSql: key must be 64 lowercase hex characters');
  return [
    'create schema if not exists wb_stack',
    'create table if not exists wb_stack.loaded (at timestamptz default now())',
    'insert into wb_stack.loaded default values',
    'create table if not exists wb_stack.snapshot (tier text not null, key text not null, restored_at timestamptz not null default now())',
    `insert into wb_stack.snapshot (tier, key) values (${q(tier)}, ${q(key)})`,
  ].join(';\n');
}

/**
 * The container-side commands of a restore, as argv after `compose exec -T db` (the dump is copied to `dumpPath` first, and the filtered
 * `pg_restore --list` to `listPath`: every entry but `MATERIALIZED VIEW DATA`, see lib/report-views.mjs; the views are refreshed after).
 */
export function pgRestoreArgs(dumpPath = '/tmp/db.dump', listPath = '/tmp/db.list') {
  return ['pg_restore', '-j', '4', '--clean', '--if-exists', '--use-list', listPath, '-U', 'postgres', '-d', 'postgres', dumpPath];
}

/**
 * Why a restore stops when report views the dump held populated are still empty after the refresh (the e2e reads them). `names` are
 * `schema.view` names only, never a value; null when there are none.
 */
export function unrefreshedViewsMessage(names) {
  if (!names.length) return null;
  return `${names.length} materialized view(s) the snapshot holds populated are still empty after the restore (refreshed as wb_ddl with wb.report_ws set to the view's workspace): ${names.join(', ')}`;
}

/** What `up --tier` does when the plan is not `restore`; null when it can go on. `wait` is handled by the caller (it polls the lock). */
export function notReadyMessage(plan, tier) {
  if (plan.action !== 'build') return null;
  return `no ${tier} snapshot for key ${plan.key.slice(0, 12)} (the code changed since the last build): build it first with \`heavy-run snapshot -- node scripts/snapshot.mjs build ${tier}\``;
}

/** The variables a restored stack records in .env.stack. */
export function tierEnv(tier, key) {
  return { WB_TIER: tier, WB_SNAPSHOT_KEY: key };
}

const WS_ROLE = /\bwb_ws_[0-9a-f]{32}\b/g;

/** The per-workspace roles (`wb_ws_<32 hex>`, cluster-wide so not in a `pg_dump`) that the dump's SQL text refers to, sorted. */
export function workspaceRolesIn(sqlText) {
  return [...new Set(String(sqlText).match(WS_ROLE) ?? [])].sort();
}

/** SQL that creates those roles as 0001_init's `private.ensure_ws_role` does (NOLOGIN, no privileges of their own); empty list gives ''. */
export function createRolesSql(roles) {
  for (const r of roles) if (!/^wb_ws_[0-9a-f]{32}$/.test(r)) throw new Error(`createRolesSql: not a workspace role name: ${r}`);
  return roles
    .map((r) => `do $$ begin if not exists (select 1 from pg_roles where rolname = '${r}') then create role ${r} nologin nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls; end if; end $$`)
    .join(';\n');
}

/** The snapshot carries the dev password hash: refuse to restore into anything but a loopback database. */
export function assertLocalTarget(url) {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    /* unparsable */
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error(`refusing to restore a snapshot into a non-local database (${host || 'unparsable url'})`);
}

// A loopback URL of the stack that built the snapshot: `<base><2 digits>` (stack.mjs's port layout). The seed writes the mocks
// (`<base>04`) into connectors.base_url and inflow_connections.config, so without a rewrite a stack on another base calls the
// builder's mock server, which may be another lane's. The same pattern text serves Postgres (ARE) and JS; the last group keeps the
// character after the port, so 566040 is never read as a port.
const STACK_URL = '(https?://(?:127\\.0\\.0\\.1|localhost)):[0-9]{3}([0-9]{2})([^0-9]|$)';
const BASE = /^[0-9]{3}$/;

/** JS mirror of stackUrlRewriteSql: every loopback stack URL in `text` moved to the ports of `base`. */
export function rewriteStackUrls(text, base) {
  if (!BASE.test(base ?? '')) throw new Error(`rewriteStackUrls: base must be 3 digits, got ${base}`);
  return String(text).replace(new RegExp(STACK_URL, 'g'), `$1:${base}$2$3`);
}

/**
 * SQL that moves the snapshot's loopback stack URLs to the ports of the restoring stack's `base`, in the URL columns the live restore
 * rewrites (URL_COLUMNS, lib/url-columns.mjs). Runs as postgres with triggers off: a URL fix is not an edit the app should see.
 */
export function stackUrlRewriteSql(base) {
  if (!BASE.test(base ?? '')) throw new Error(`stackUrlRewriteSql: base must be 3 digits, got ${base}`);
  const p = q(STACK_URL);
  const r = q(`\\1:${base}\\2\\3`);
  return [
    'set local session_replication_role = replica',
    ...URL_COLUMNS.map(({ table, column, json }) => json
      ? `update ${table} set ${column} = regexp_replace(${column}::text, ${p}, ${r}, 'g')::jsonb where ${column}::text ~ ${p}`
      : `update ${table} set ${column} = regexp_replace(${column}, ${p}, ${r}, 'g') where ${column} ~ ${p}`),
  ].join(';\n');
}
