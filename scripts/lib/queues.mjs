// Pure helpers for scripts/queues.mjs (Supabase reduction Q5, §6.9/§6.12): argument parsing, guards and the SQL text.
// No process, database or Redis access here.

export const QUEUE_PREFIX = '{wb}';
export const DEFAULT_REDIS_URL = 'redis://127.0.0.1:56179';
export const QUEUE_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
// the outbox queues (apps/server bullmq-transport OUTBOX_QUEUES) plus the system scheduler queue
export const KNOWN_QUEUES = ['wb_jobs', 'wb_events', 'inflow_jobs', 'wb_maintenance', 'wb_platform', 'wb_system'];
// the live Redis port on the box (never touched without --live)
export const LIVE_REDIS_PORT = 6390;
export const COMMANDS = ['rebuild', 'flush', 'status'];

/** `{ cmd, queue, yes }` or `{ error }`. Flags: `--queue <name>` (or `--queue=<name>`), `--yes`. */
export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (!COMMANDS.includes(cmd)) return { error: `usage: node scripts/queues.mjs ${COMMANDS.join('|')} [--queue <name>] [--yes] [--live]` };
  const out = { cmd, queue: null, yes: false, live: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--yes') out.yes = true;
    else if (a === '--live') out.live = true;
    else if (a === '--queue') out.queue = rest[++i] ?? '';
    else if (a.startsWith('--queue=')) out.queue = a.slice('--queue='.length);
    else return { error: `unknown argument: ${a}` };
  }
  return out;
}

/** The refusal for a command that may not run with these args, or null. `flush` needs ONE known queue and `--yes`; `rebuild` needs `--yes`. */
export function guard({ cmd, queue, yes }) {
  if (queue !== null && !QUEUE_NAME_RE.test(queue)) return `invalid queue name "${queue}" (lowercase letters, digits, underscore)`;
  if (cmd === 'flush') {
    if (!queue) return 'refusing: flush needs --queue <name> (one queue; there is no flush-all)';
    if (!KNOWN_QUEUES.includes(queue)) return `refusing: unknown queue ${queue} (known: ${KNOWN_QUEUES.join(', ')})`;
    if (!yes) return `refusing: flush obliterates every job of queue ${queue} under ${QUEUE_PREFIX}; pass --yes to confirm`;
  }
  if (cmd === 'rebuild' && !yes) return 'refusing: rebuild rewrites outbox rows (dispatched -> pending); pass --yes to confirm';
  if (queue !== null && cmd === 'rebuild' && !KNOWN_QUEUES.includes(queue)) return `refusing: unknown queue ${queue}`;
  return null;
}

/** A URL with the password replaced by `***` (for printing). */
export function maskUrl(url) {
  const u = new URL(url);
  if (u.password) u.password = '***';
  return u.toString().replace(/\/$/, '');
}

/** Refusal for a Redis target that looks live: the live port or any password-bearing URL needs `--live`. */
export function redisRefusal(target, live) {
  if (live) return null;
  const u = new URL(target.url);
  if (target.port === LIVE_REDIS_PORT) return `refusing: port ${LIVE_REDIS_PORT} is the live Redis; pass --live to use it`;
  if (u.password || u.username) return 'refusing: a REDIS_URL with credentials looks like a shared/live Redis; pass --live to use it';
  return null;
}

export function isLocalHost(host) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
}

/** The Redis URL to use: REDIS_URL when given (any host, the caller chose it), else the local sidecar. */
export function redisTarget(env) {
  const url = env.REDIS_URL || DEFAULT_REDIS_URL;
  const u = new URL(url);
  return { url, host: u.hostname, port: Number(u.port || 6379), local: isLocalHost(u.hostname), explicit: Boolean(env.REDIS_URL) };
}

/**
 * `rebuild`: every `dispatched` row goes back to `pending` with generation+1 (its BullMQ job is gone after a Redis loss; the
 * new generation is a new jobId, so a leftover job fence-misses); `pending` rows are already queued for the relay. The relay
 * re-adds them. consumed / dead / cancelled rows are never touched. `$1` is the queue or null for all.
 */
export const REBUILD_SQL = `
  with u as (
    update public.queue_outbox set state = 'pending', generation = generation + 1, dispatched_at = null
     where state = 'dispatched' and ($1::text is null or queue = $1)
    returning 1)
  select (select count(*) from u)::int as reset,
         (select count(*) from public.queue_outbox where state = 'pending' and ($1::text is null or queue = $1))::int as pending`;

export const STATUS_SQL = `
  select queue, state, count(*)::int as n from public.queue_outbox
   where ($1::text is null or queue = $1) group by queue, state order by queue, state`;

/** Rows of STATUS_SQL as aligned text lines. */
export function formatStatus(rows) {
  if (rows.length === 0) return ['(no outbox rows)'];
  const w = Math.max(5, ...rows.map((r) => r.queue.length));
  return [`${'queue'.padEnd(w)}  ${'state'.padEnd(10)}  count`, ...rows.map((r) => `${r.queue.padEnd(w)}  ${r.state.padEnd(10)}  ${r.n}`)];
}
