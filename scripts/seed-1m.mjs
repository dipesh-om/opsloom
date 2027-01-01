#!/usr/bin/env node
// 1M-row seeder for the perf checks (R14).
//
//   node scripts/seed-1m.mjs [--rows 1000000] [--workspace acme] [--table perf_orders] [--fresh] [--out <file>]
//
// Signs in as alice, creates (or reuses) module `perf` with tables `perf_customers` (1000 rows) and `perf_orders`
// (PERF_COLUMNS) through the platform API (`/v1`, so the tables are real generated tables), then bulk-loads rows
// as `postgres` over DB_URL in 100k batches with triggers off, fills `search_text` with A's
// `private.row_search_text`, moves the per-table row sequence past the loaded rows and analyzes.
// `--fresh` archives and purges both tables first. A re-run without `--fresh` only tops a table up to `--rows`. Only
// tables in module `perf` are ever purged or loaded: a `--table` key that belongs to another module is refused.
// `--out` writes `{tableId, columns: {<key>: <columnId>}, sample: {customerId, userId}}`.
//
// Env: DB_URL (postgres, local stack), PLATFORM_URL and BUILDER_URL (the Origin Better Auth checks) are required, with no
// default: ports 3001-3005 on 127.0.0.1 belong to someone else. Every URL must be local.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Throws: an unset URL is an error, never a fallback onto someone else's ports. */
export function fail(message) {
  throw new Error(message);
}
import pg from 'pg';
import { signInForToken } from './lib/better-auth-token.mjs';
import {
  PERF_MODULE, PERF_CUSTOMERS, PERF_ORDERS, PERF_CUSTOMER_ROWS, PERF_COLUMNS, PERF_CUSTOMER_COLUMNS, BATCH_ROWS,
  rowsInsertQuery, buildMeta, sequenceName, uuidArray, ident, hex,
} from './lib/perf/rows-sql.mjs';

export const ALICE = { email: 'alice@example.com', password: 'password123' };
/** A table key as `--table` accepts it. */
export const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

/** @returns {{rows: number; workspace: string; table: string; fresh: boolean; out: string | null}} */
export function parseArgs(argv) {
  const o = { rows: 1_000_000, workspace: 'acme', table: PERF_ORDERS, fresh: false, out: null };
  const args = [...argv];
  while (args.length) {
    let a = args.shift();
    let v;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { v = a.slice(eq + 1); a = a.slice(0, eq); }
    const value = () => {
      if (v === undefined) v = args.shift();
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--rows': {
        const s = value();
        if (!/^[1-9][0-9]*$/.test(s)) throw new Error(`--rows must be a positive integer, got ${JSON.stringify(s)}`);
        o.rows = Number(s);
        break;
      }
      case '--workspace': o.workspace = value(); break;
      case '--table': {
        o.table = value();
        if (!KEY_RE.test(o.table)) throw new Error(`--table must be a table key (${KEY_RE}), got ${JSON.stringify(o.table)}`);
        if (o.table === PERF_CUSTOMERS) throw new Error(`--table cannot be ${PERF_CUSTOMERS} (the seeder's link target table)`);
        break;
      }
      case '--out': o.out = value(); break;
      case '--fresh': o.fresh = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/** Throws unless `url` points at 127.0.0.1 or localhost. */
export function assertLocal(url, name) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (!LOCAL_HOSTS.has(host)) throw new Error(`${name} host ${host} is not local (127.0.0.1/localhost); refusing to write`);
}

/** Inclusive [from, to] slices of at most `size` rows. */
export function batches(from, to, size = BATCH_ROWS) {
  const out = [];
  for (let lo = from; lo <= to; lo += size) out.push([lo, Math.min(lo + size - 1, to)]);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------

/** `/v1` caller with alice's bearer token: `call(method, path, body?)` → parsed JSON; throws on non-2xx. */
export function api(base, token) {
  return async (method, p, body) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${p} → ${res.status} ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : null;
  };
}

/** Signs in as alice through Better Auth (the user id is read from the token's `sub`). @returns {Promise<{token: string; userId: string}>} */
export async function signIn(platformUrl) {
  const token = await signInForToken(platformUrl, ALICE.email, ALICE.password, { origin: process.env.BUILDER_URL });
  const { sub } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  return { token, userId: sub };
}

/**
 * The table with `key` in the workspace (keys are unique per workspace), or null. Throws when it belongs to a module
 * other than `perf`: `--table` is free text, and the seeder purges (`--fresh`) or bulk-loads what it finds, so it
 * must never touch a real table that happens to share the key.
 */
async function findTable(db, wsId, key) {
  const { rows } = await db.query(
    `select t.id, t.archived_at, m.key as module_key from public.data_tables t
       left join public.modules m on m.workspace_id = t.workspace_id and m.id = t.module_id
      where t.workspace_id = $1 and t.key = $2`,
    [wsId, key]);
  const t = rows[0] ?? null;
  if (t && t.module_key !== PERF_MODULE.key) {
    throw new Error(`table ${key} exists in module ${t.module_key ?? t.id}, not ${PERF_MODULE.key}; refusing to purge or seed it (pick another --table)`);
  }
  return t;
}

async function purge(call, db, wsId, key) {
  const t = await findTable(db, wsId, key);
  if (!t) return;
  if (!t.archived_at) await call('POST', `/v1/tables/${t.id}/archive`);
  await call('POST', `/v1/tables/${t.id}/purge`);
  console.log(`${key}: purged ${t.id}`);
}

async function ensureModule(call, ws) {
  const mods = await call('GET', `/v1/workspaces/${encodeURIComponent(ws)}/modules`);
  return mods.find((m) => m.key === PERF_MODULE.key) ?? (await call('POST', `/v1/workspaces/${encodeURIComponent(ws)}/modules`, PERF_MODULE));
}

async function ensureTable(call, db, wsId, moduleId, key, columns) {
  let found = await findTable(db, wsId, key);
  if (found?.archived_at) {
    await call('POST', `/v1/tables/${found.id}/purge`); // an archived table still holds the key
    found = null;
  }
  let table = found ? await call('GET', `/v1/tables/${found.id}`) : await call('POST', `/v1/modules/${moduleId}/tables`, { key, name: key });
  const have = new Map(table.columns.filter((c) => !c.deletedAt).map((c) => [c.key, c]));
  let added = 0;
  for (const col of columns) {
    const cur = have.get(col.key);
    if (cur && cur.type !== col.type) throw new Error(`${key}.${col.key} is ${cur.type}, expected ${col.type}; re-run with --fresh`);
    if (!cur) { await call('POST', `/v1/tables/${table.id}/columns`, col); added++; }
  }
  if (added) table = await call('GET', `/v1/tables/${table.id}`);
  console.log(`${key}: ${found ? 'reused' : 'created'} ${table.id}${added ? ` (+${added} columns)` : ''}`);
  return table;
}

/**
 * The workspace schema holding table `table`, read from the database (`pg_class`/`pg_namespace`), not computed from ids.
 * Bare table names repeat across workspaces; then the schema whose `wb_row_before` trigger config names `tableId` wins.
 */
export async function resolveSchema(db, tableId, table) {
  const { rows } = await db.query(
    `select n.nspname, exists (
              select 1 from pg_trigger g
               where g.tgrelid = c.oid and g.tgname = 'wb_row_before'
                 and (position($2::bytea in g.tgargs) > 0 or position($3::bytea in g.tgargs) > 0)) as owns
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relname = $1 and c.relkind in ('r', 'p') and n.nspname like 'data\\_%' order by n.nspname`,
    [table, Buffer.from(String(tableId)), Buffer.from(hex(tableId))]);
  if (rows.length === 0) throw new Error(`table ${table} not found in any data_* schema`);
  if (rows.length === 1) return rows[0].nspname;
  const owners = rows.filter((r) => r.owns);
  if (owners.length === 1) return owners[0].nspname;
  throw new Error(`cannot tell which of ${rows.map((r) => r.nspname).join(', ')} holds table ${table} (${tableId})`);
}

/**
 * Catalog rows of a generated table: the workspace schema and bare table name (both identifier-checked) and the live
 * non-system columns (`id, key, type, physical_name, link_table_id`) in position order.
 */
export async function loadTableCatalog(db, tableId) {
  const { rows: [t] } = await db.query('select workspace_id, physical_name from public.data_tables where id = $1', [tableId]);
  if (!t) throw new Error(`table ${tableId} not found in data_tables`);
  const { rows: columns } = await db.query(
    `select id, key, type, physical_name, link_table_id from public.data_columns
      where table_id = $1 and deleted_at is null and not is_system order by position, key`, [tableId]);
  const table = String(t.physical_name).split('.').pop().replace(/"/g, '');
  ident(table);
  const schema = await resolveSchema(db, tableId, table);
  ident(schema);
  return { workspaceId: t.workspace_id, physicalName: t.physical_name, schema, table, columns };
}

async function loadMeta(db, tableId) {
  const { physicalName, schema, table, columns } = await loadTableCatalog(db, tableId);
  const { rows: trg } = await db.query(
    `select tgargs from pg_trigger where tgrelid = format('%I.%I', $1::text, $2::text)::regclass and tgname = 'wb_row_before'`, [schema, table]);
  if (!trg[0]) throw new Error(`${schema}.${table} has no wb_row_before trigger`);
  return buildMeta({ schema, physicalName, columns, tgargs: trg[0].tgargs });
}

async function seedTable(db, key, tableDto, total, ctx) {
  const meta = await loadMeta(db, tableDto.id);
  const qualified = `"${meta.schema}"."${meta.table}"`;
  const { rows: [{ n }] } = await db.query(`select coalesce(max(row_no), 0)::bigint as n from ${qualified}`);
  const start = Number(n) + 1;
  const t0 = Date.now();
  for (const [lo, hi] of batches(start, total)) {
    try {
      await db.query('begin');
      await db.query('set local session_replication_role = replica');
      await db.query(rowsInsertQuery(meta, lo, hi, ctx));
      await db.query('commit');
    } catch (e) {
      await db.query('rollback').catch(() => {});
      throw e;
    }
    process.stdout.write(`\r${key}: ${hi} / ${total}`);
  }
  const secs = (Date.now() - t0) / 1000; // insert time only (setval/analyze excluded from rows/s)
  const inserted = Math.max(0, total - start + 1);
  if (inserted) process.stdout.write('\n');
  // Rev 7 H4: row_no comes from the per-table sequence; move it past the loaded rows.
  await db.query(`select setval($1::regclass, greatest((select max(row_no) from ${qualified}), 1))`, [sequenceName(meta.schema, tableDto.id)]);
  await db.query(`analyze ${qualified}`);
  const { rows: [{ c }] } = await db.query(`select count(*)::bigint as c from ${qualified}`);
  console.log(`${key}: ${c} rows (${inserted} inserted in ${secs.toFixed(1)} s, ${inserted ? Math.round(inserted / Math.max(secs, 0.001)) : 0} rows/s)`);
  return meta;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const DB_URL = process.env.DB_URL || 'postgresql://postgres:postgres@127.0.0.1:55322/postgres';
  const PLATFORM_URL = (process.env.PLATFORM_URL || fail('PLATFORM_URL is not set: set it to the API of the stack you own')).replace(/\/$/, '');
  assertLocal(DB_URL, 'DB_URL');
  assertLocal(PLATFORM_URL, 'PLATFORM_URL');

  const { token, userId } = await signIn(PLATFORM_URL);
  const call = api(PLATFORM_URL, token);
  const db = new pg.Client({ connectionString: DB_URL });
  await db.connect();
  try {
    const { rows: [ws] } = await db.query('select id from public.workspaces where slug = $1 or id::text = $1', [args.workspace]);
    if (!ws) throw new Error(`workspace ${args.workspace} not found`);

    if (args.fresh) {
      await purge(call, db, ws.id, args.table); // the link source first: its link column targets customers
      await purge(call, db, ws.id, PERF_CUSTOMERS);
    }
    const mod = await ensureModule(call, args.workspace);
    const customers = await ensureTable(call, db, ws.id, mod.id, PERF_CUSTOMERS, PERF_CUSTOMER_COLUMNS);
    const nameCol = customers.columns.find((c) => c.key === 'name');
    if (!customers.titleColumnId && nameCol) await call('PATCH', `/v1/tables/${customers.id}`, { titleColumnId: nameCol.id });
    const orderColumns = PERF_COLUMNS.map((c) => (c.type === 'link' ? { ...c, linkTableId: customers.id } : c));
    const orders = await ensureTable(call, db, ws.id, mod.id, args.table, orderColumns);

    const { rows: memberRows } = await db.query(
      `select user_id from public.workspace_members where workspace_id = $1 and status = 'active' order by user_id`, [ws.id]);
    const members = memberRows.map((r) => r.user_id);
    if (!members.length) throw new Error(`workspace ${args.workspace} has no active members`);

    // customers: only text columns, so no link targets are needed yet
    const cMeta = await seedTable(db, PERF_CUSTOMERS, customers, PERF_CUSTOMER_ROWS, { members, actor: userId });
    const { rows: targets } = await db.query(`select id from "${cMeta.schema}"."${cMeta.table}" where archived_at is null order by row_no limit ${PERF_CUSTOMER_ROWS}`);
    const targetIds = targets.map((r) => r.id);
    await seedTable(db, args.table, orders, args.rows, { members, targetIds: uuidArray(targetIds), targetCount: targetIds.length, actor: userId });

    if (args.out) {
      const out = {
        tableId: orders.id,
        columns: Object.fromEntries(orders.columns.filter((c) => !c.deletedAt).map((c) => [c.key, c.id])),
        sample: { customerId: targetIds[0], userId },
      };
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
      fs.writeFileSync(args.out, JSON.stringify(out, null, 2) + '\n');
      console.log(`wrote ${args.out}`);
    }
    console.log(`table id: ${orders.id}`);
  } finally {
    await db.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
