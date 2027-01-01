#!/usr/bin/env node
// Local optional read replica (spec §2.12.1, decision X6, Task 12a): `npm run db:replica:up` / `db:replica:down`,
// wrapping `docker compose -f dev/replica/docker-compose.yml`. See dev/replica/README.md for what this
// does and does not work against (in particular: a self-hosted Supabase stack whose primary lacks a replication entry
// in pg_hba.conf cannot be streamed from — see the README's "primary has no replication entry" section).
//
//   node scripts/db-replica.mjs up      docker compose up -d; run primary-setup.sql against the primary; wait until
//                                        the replica reports pg_is_in_recovery() = true; print DATABASE_URL_READ=…
//   node scripts/db-replica.mjs down    docker compose down -v (the replica's data is always rebuilt from a fresh
//                                        pg_basebackup on the next `up`, so nothing is lost by removing the volume)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_FILE = path.join(root, 'dev/replica/docker-compose.yml');

const REPLICA_PORT = Number(process.env.WB_REPLICA_PORT || 55330);
const REPLICA_USER = process.env.WB_REPLICA_USER || 'wb_service';
const REPLICA_PASSWORD = process.env.WB_REPLICA_PASSWORD || 'wb_service_local';
const REPLICATOR_PASSWORD = process.env.WB_REPLICATOR_PASSWORD || 'wb_replicator_local';
// The primary the replica streams from (§8 DATABASE_URL_DIRECT). A per-worktree stack's Postgres is on <base>22 (scripts/lib/stack.mjs portsFor); set WB_PRIMARY_PORT. The default 55322 is the old CLI port.
const PRIMARY_HOST = process.env.WB_PRIMARY_HOST || 'host.docker.internal';
const PRIMARY_PORT = Number(process.env.WB_PRIMARY_PORT || 55322);
// The admin connection primary-setup.sql runs against (from the host, not from inside the replica container).
const PRIMARY_ADMIN_URL = process.env.DATABASE_URL_ADMIN || process.env.DATABASE_URL_DIRECT || 'postgresql://postgres:postgres@127.0.0.1:55322/postgres';

const READY_TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;

function compose(args) {
  const r = spawnSync('docker', ['compose', '-f', COMPOSE_FILE, ...args], {
    stdio: 'inherit',
    env: {
      ...process.env,
      WB_REPLICA_PORT: String(REPLICA_PORT),
      WB_REPLICATOR_PASSWORD: REPLICATOR_PASSWORD,
      WB_PRIMARY_HOST: PRIMARY_HOST,
      WB_PRIMARY_PORT: String(PRIMARY_PORT),
    },
  });
  if (r.status !== 0) throw new Error(`docker compose ${args.join(' ')} exited ${r.status}`);
}

async function runPrimarySetup() {
  const sql = fs.readFileSync(path.join(root, 'dev/replica/primary-setup.sql'), 'utf8').replace(/:'replicator_password'/g, `'${REPLICATOR_PASSWORD.replace(/'/g, "''")}'`);
  const c = new pg.Client({ connectionString: PRIMARY_ADMIN_URL });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

async function waitUntilReplicating() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastErr;
  while (Date.now() < deadline) {
    const c = new pg.Client({
      host: '127.0.0.1',
      port: REPLICA_PORT,
      user: REPLICA_USER,
      password: REPLICA_PASSWORD,
      database: 'postgres',
      connectionTimeoutMillis: 2_000,
    });
    try {
      await c.connect();
      const { rows } = await c.query('select pg_is_in_recovery() as recovering');
      await c.end();
      if (rows[0]?.recovering === true) return;
      lastErr = new Error('replica reports pg_is_in_recovery() = false');
    } catch (err) {
      lastErr = err;
      try {
        await c.end();
      } catch {
        // already closed
      }
    }
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
  throw new Error(`replica did not reach pg_is_in_recovery() = true within ${READY_TIMEOUT_MS}ms: ${lastErr?.message ?? 'unknown'}`);
}

async function up() {
  console.log('wb-replica: running primary-setup.sql against the primary …');
  await runPrimarySetup();
  console.log('wb-replica: docker compose up -d …');
  compose(['up', '-d']);
  console.log('wb-replica: waiting for pg_is_in_recovery() = true …');
  await waitUntilReplicating();
  console.log(`DATABASE_URL_READ=postgresql://${REPLICA_USER}:${REPLICA_PASSWORD}@127.0.0.1:${REPLICA_PORT}/postgres`);
}

function down() {
  compose(['down', '--volumes']);
}

const [cmd] = process.argv.slice(2);
try {
  if (cmd === 'up') await up();
  else if (cmd === 'down') down();
  else {
    console.log('usage: node scripts/db-replica.mjs up | down');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`\nwb-replica: ${e.message}`);
  process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
