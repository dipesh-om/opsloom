import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { DbService } from '../../src/db/db.service';
import { lsnValue } from '../../src/db/lsn';

// 02-interfaces.md §10, Task 12a (decision X6): test support for the optional local read replica
// (`dev/replica/`). `replica_routing.int-spec.ts` gates its replica-requiring `describe` blocks on
// `replicaAvailable()`, printing `REPLICA_SKIP_REASON`; its "no replica configured" cases always run.

const COMPOSE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../dev/replica/docker-compose.yml');

/** True when this test run has a replica configured (`DATABASE_URL_READ` set, non-empty). */
export function replicaAvailable(): boolean {
  return Boolean(process.env.DATABASE_URL_READ?.trim());
}

export const REPLICA_SKIP_REASON =
  'DATABASE_URL_READ is not set: no local replica configured for this run (npm run db:replica:up; see dev/replica/README.md — ' +
  "on this box's self-hosted Supabase stack a real replica cannot be started at all, per that README's \"Self-hosted Supabase\" section)";

export interface RoutingLogEntry {
  target: 'replica' | 'primary';
  reason: string;
}

let log: RoutingLogEntry[] = [];
let unsubscribe: (() => void) | null = null;

/** Called by `createTestApp` (and with `null` on close): (re)subscribes to the app's `DbService` routing decisions. */
export function bindReplicaApp(app: INestApplication | null): void {
  unsubscribe?.();
  unsubscribe = null;
  log = [];
  if (!app) return;
  unsubscribe = app.get(DbService).addMetricsSink({
    dbRead: (target, reason) => log.push({ target, reason }),
    dbReadRetry: () => undefined,
  });
}

/** Every `withTenantRead` routing decision of the bound app, in order, since the last `bindReplicaApp`/`resetRoutingLog`. */
export function routingLog(): readonly RoutingLogEntry[] {
  return log;
}

export function resetRoutingLog(): void {
  log = [];
}

function replicaAdminUrl(): string {
  return process.env.DATABASE_URL_READ_ADMIN ?? 'postgresql://postgres:postgres@127.0.0.1:55330/postgres';
}

async function withReplicaAdmin<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: replicaAdminUrl() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** `select pg_wal_replay_pause()` as `postgres` on the replica (:55330). */
export async function pauseReplay(): Promise<void> {
  await withReplicaAdmin((c) => c.query('select pg_wal_replay_pause()'));
}

/** `select pg_wal_replay_resume()` as `postgres` on the replica (:55330). */
export async function resumeReplay(): Promise<void> {
  await withReplicaAdmin((c) => c.query('select pg_wal_replay_resume()'));
}

/** Polls until the replica's `pg_last_wal_replay_lsn()` is at or past `lsn` (numeric compare) or `timeoutMs` elapses. */
export async function waitForReplay(lsn: string, timeoutMs = 15_000): Promise<void> {
  const want = lsnValue(lsn);
  if (want === null) throw new Error(`waitForReplay: malformed LSN ${JSON.stringify(lsn)}`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const have = await withReplicaAdmin(async (c) => {
      const r = await c.query<{ lsn: string | null }>('select pg_last_wal_replay_lsn()::text as lsn');
      return r.rows[0]?.lsn ?? null;
    });
    if (have !== null) {
      const v = lsnValue(have);
      if (v !== null && v >= want) return;
    }
    if (Date.now() >= deadline) throw new Error(`waitForReplay: replica did not reach ${lsn} within ${timeoutMs}ms (last: ${have})`);
    await new Promise((res) => setTimeout(res, 200));
  }
}

function compose(args: string[]): void {
  const r = spawnSync('docker', ['compose', '-f', COMPOSE_FILE, ...args], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`docker compose ${args.join(' ')} exited ${r.status}`);
}

/** `docker compose stop` (keeps the container and its data; `startReplica` brings it back). */
export function stopReplica(): void {
  compose(['stop']);
}

/** `docker compose start` after `stopReplica`. */
export function startReplica(): void {
  compose(['start']);
}
