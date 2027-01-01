#!/usr/bin/env node
// Queue tooling (Supabase reduction Q5, §6.9/§6.12). pgmq is purged: the outbox + BullMQ is the only queue.
//
//   node scripts/queues.mjs status  [--queue <name>]   outbox rows by queue and state
//   node scripts/queues.mjs rebuild --yes [--queue <name>]  after a Redis loss: dispatched -> pending (generation+1) so the relay
//                                                      re-adds every live message; pending rows are already queued
//   node scripts/queues.mjs flush --queue <name> --yes [--live] obliterate ONE BullMQ queue under the {wb} prefix (never FLUSHALL);
//                                                      the outbox is untouched: run `rebuild` after it to re-enqueue
//
// DB_URL defaults to the local stack (as scripts/db.mjs). Redis is REDIS_URL, else the local sidecar 127.0.0.1:56179.
// rebuild refuses a non-local DB (same guard as db.mjs reset); flush refuses port 6390 or a URL with credentials without --live.
// rebuild and flush are for a stopped relay or a lost Redis; on a live queue a rebuilt message may run twice (the fence makes
// the second run a no-op for ledgered jobs).

import { fileURLToPath } from 'node:url';
import { Queue } from 'bullmq';
import pg from 'pg';
import IORedis from 'ioredis';
import { checkResetTarget, parseTarget } from './lib/db/wipe.mjs';
import { QUEUE_PREFIX, REBUILD_SQL, STATUS_SQL, formatStatus, guard, maskUrl, parseArgs, redisRefusal, redisTarget } from './lib/queues.mjs';

const DB_URL = process.env.DB_URL || 'postgresql://postgres:postgres@127.0.0.1:55322/postgres';

async function withDb(fn) {
  const c = new pg.Client({ connectionString: DB_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

export async function main(argv, env = process.env) {
  const dbUrl = env.DB_URL || DB_URL;
  const args = parseArgs(argv);
  if (args.error) return console.error(args.error), 2;
  const refusal = guard(args);
  if (refusal) return console.error(refusal), 1;
  if (args.cmd === 'status') {
    const rows = await withDb((c) => c.query(STATUS_SQL, [args.queue]).then((r) => r.rows));
    console.log(formatStatus(rows).join('\n'));
    return 0;
  }
  if (args.cmd === 'rebuild') {
    try {
      checkResetTarget({ dbUrl, adminUrl: dbUrl }); // local, direct session port, never 5432 (same guard as db.mjs reset)
    } catch (e) {
      return console.error(`refusing rebuild: ${e.message}`), 1;
    }
    const t = parseTarget(dbUrl);
    console.log(`rebuild on ${t.db}@${t.host}:${t.port}`);
    const r = await withDb(async (c) => {
      await c.query('begin');
      const res = await c.query(REBUILD_SQL, [args.queue]);
      await c.query("select pg_notify('wb_outbox', 'rebuild')");
      await c.query('commit');
      return res.rows[0];
    });
    console.log(`rebuild${args.queue ? ` ${args.queue}` : ''}: ${r.reset} dispatched row(s) reset to pending; ${r.pending} pending in all (the relay re-adds them)`);
    return 0;
  }
  const t = redisTarget(env);
  const refused = redisRefusal(t, args.live);
  if (refused) return console.error(refused), 1;
  console.log(`flush ${args.queue} on ${maskUrl(t.url)} (${t.local ? 'local' : 'REMOTE, from REDIS_URL'}), prefix ${QUEUE_PREFIX}`);
  // the full URL: password, db index and tls (rediss://) are kept; fail fast instead of retrying forever
  const connection = new IORedis(t.url, { maxRetriesPerRequest: null, connectTimeout: 5000, retryStrategy: () => null, enableOfflineQueue: true });
  connection.on('error', () => undefined);
  const q = new Queue(args.queue, { connection, prefix: QUEUE_PREFIX });
  q.on('error', () => undefined);
  try {
    await Promise.race([
      q.obliterate({ force: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`redis did not answer within 15 s (${maskUrl(t.url)})`)), 15_000).unref()),
    ]);
  } finally {
    await q.close().catch(() => undefined);
    connection.disconnect();
  }
  console.log(`flush ${args.queue}: obliterated (the outbox is untouched; run rebuild to re-enqueue)`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
}
