// Pieces of `snapshot.mjs build` that need no docker or server: the per-tier lock, the drain wait, the SQL and the stop-by-pid check.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertDrained, cacheRoot } from './snapshot-cache.mjs';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/**
 * One builder per tier. The lock file holds the builder's pid; a lock whose pid is gone is stale and is taken over.
 * Returns `{ release }`, or `null` when another live builder holds it.
 */
export function acquireLock(tier, { pid = process.pid, root = cacheRoot() } = {}) {
  const dir = path.join(root, tier);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, '.lock');
  const mine = path.join(dir, `.lock.${pid}.${process.hrtime.bigint()}`);
  fs.writeFileSync(mine, String(pid), { mode: 0o600 });
  const release = () => {
    try {
      if (fs.readFileSync(file, 'utf8') === String(pid)) fs.rmSync(file, { force: true }); // only a lock this builder still owns
    } catch {
      /* already gone */
    }
  };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.linkSync(mine, file); // atomic: the file appears with the pid already in it
        return { release };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const text = fs.readFileSync(file, 'utf8');
        const holder = Number(text);
        if (Number.isInteger(holder) && holder > 0 && alive(holder)) return null;
        if (fs.readFileSync(file, 'utf8') === text) fs.rmSync(file, { force: true }); // stale, and still the same stale lock
      }
    }
    return null;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

/** True when a builder holds the tier lock (a restorer waits instead of building). */
export function lockHeld(tier, { root = cacheRoot() } = {}) {
  try {
    const holder = Number(fs.readFileSync(path.join(root, tier, '.lock'), 'utf8'));
    return Number.isInteger(holder) && holder > 0 && alive(holder);
  } catch {
    return false;
  }
}

/**
 * The SQL half of the drain counts: outbox rows that are pending AND due now, and run timers due within 10 minutes. A pending row
 * with a future `available_at` is a scheduled job (the hourly `db_roles.check` per workspace), not work in flight.
 */
export const DRAIN_SQL = `select
  (select count(*) from public.queue_outbox where state = 'pending' and available_at <= now())::int as "outboxPending",
  (select count(*) from public.run_timers where status in ('pending', 'enqueued') and due_at < now() + interval '10 minutes')::int as "timersDueSoon"`;

/** Exact row counts of every user table (public, identity and the per-workspace data_* schemas), for the manifest and the restore check. */
export const COUNTS_SQL = `select table_schema || '.' || table_name as t,
  (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text as n
  from information_schema.tables
  where table_type = 'BASE TABLE' and (table_schema in ('public', 'identity') or table_schema like 'data\\_%')
  order by 1`;

/** Sessions and throttle state must not be saved (a restored stack would start with someone's session or a spent bucket); nor the JWKS, whose private keys are encrypted with the build stack's own BETTER_AUTH_SECRET (a restored stack has another and could not sign a token). The server makes new keys on its first token. */
export const SCRUB_SQL = ['truncate identity.sessions', 'truncate public.rate_buckets', 'truncate identity.jwks'];

/**
 * Polls `read()` (`{outboxPending, timersDueSoon, jobsWaiting, jobsActive}`) until all are zero or `timeoutMs` passes, then
 * `assertDrained` (so a build that never settles fails with the field that is still nonzero).
 */
export async function waitDrained({ read, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = 600_000, pollMs = 2000, now = Date.now }) {
  const end = now() + timeoutMs;
  for (;;) {
    const c = await read();
    if (Object.values(c).every((n) => n === 0) || now() >= end) {
      assertDrained(c);
      return c;
    }
    await sleep(pollMs);
  }
}

/** The working directory of a process; throws ENOENT when it is gone. macOS has no /proc, so lsof answers there. */
export function processCwd(pid) {
  if (process.platform !== 'darwin') return fs.readlinkSync(`/proc/${pid}/cwd`);
  const line = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).stdout?.split('\n').find((l) => l.startsWith('n'));
  if (!line) throw Object.assign(new Error(`no working directory for pid ${pid}`), { code: 'ENOENT' });
  return line.slice(1);
}

/** Throws unless the process's working directory is inside `root`: a process is stopped only when it is one this worktree started. */
export function assertOwnProcess(pid, root, cwdOf = processCwd) {
  const cwd = cwdOf(pid);
  const rel = path.relative(root, cwd);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`refusing to stop pid ${pid}: its cwd ${cwd} is outside ${root}`);
}

/**
 * BullMQ job counts of the queues into the drain fields. `wb_system` holds the scheduler's repeatable jobs, which sit in `delayed`
 * for good (13 of them on a fresh stack): they are not work in flight. Delayed jobs of any other queue (a timer, a retry) are.
 * @param {Record<string, {waiting?: number; active?: number; delayed?: number; prioritized?: number}>} byQueue
 */
export function jobFields(byQueue) {
  let jobsWaiting = 0;
  let jobsActive = 0;
  for (const [q, c] of Object.entries(byQueue)) {
    jobsWaiting += (c.waiting ?? 0) + (c.prioritized ?? 0) + (q === 'wb_system' ? 0 : (c.delayed ?? 0));
    jobsActive += c.active ?? 0;
  }
  return { jobsWaiting, jobsActive };
}

/**
 * The tier lock, or - when `timeoutMs` > 0 and another job holds it - a wait for that job's build of the same key. Several e2e shards of one run
 * share one run-scoped store (scripts/ci/snapshot-store.mjs): the first builds, the others wait here and then restore it. Returns `{ lock }` (build)
 * or `{ built: true }` (another job finished it). A builder that failed releases the lock without a manifest: the next poll takes it over.
 * `timeoutMs` 0 is the local default: a held lock is refused at once.
 */
export async function waitForBuild({ tryLock, built, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, timeoutMs = 0, pollMs = 5000, tier = 't1' }) {
  const end = now() + timeoutMs;
  for (;;) {
    const lock = tryLock();
    if (lock) return { lock };
    if (built()) return { built: true };
    if (timeoutMs <= 0) throw new Error(`another ${tier} build holds the lock`);
    if (now() >= end) throw new Error(`the ${tier} build of another job is still held after ${Math.round(timeoutMs / 1000)} s`);
    await sleep(pollMs);
  }
}
