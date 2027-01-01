import { adminSql } from './db';
import type { INestApplication } from '@nestjs/common';
import { JOBS_CONFIG } from '../../src/modules/jobs/jobs.config';

// Test helpers over `public.queue_outbox` (the only queue since pgmq was purged). Queues are implicit now: there is no
// create/drop; a test that needs isolation deletes ITS rows (by workspace or idempotency key) and drains with `drainQueue`.

export type OutboxState = 'pending' | 'dispatched' | 'consumed' | 'dead' | 'cancelled';

export interface OutboxRow {
  workspace_id: string;
  id: string;
  queue: string;
  message: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  job_id: string | null;
  generation: number;
  available_at: Date;
  state: OutboxState;
}

/** Filter: a workspace, or message idempotency keys; with no filter every row of the queue. */
export interface OutboxFilter {
  workspaceId?: string;
  idempotencyKeys?: string[];
}

function where(queue: string | null, state: OutboxState | OutboxState[] | undefined, f: OutboxFilter | undefined): { text: string; args: unknown[] } {
  const conds: string[] = [];
  const args: unknown[] = [];
  if (queue) conds.push(`queue = $${args.push(queue)}`);
  if (state) conds.push(`state = any($${args.push(Array.isArray(state) ? state : [state])}::text[])`);
  if (f?.workspaceId) conds.push(`workspace_id = $${args.push(f.workspaceId)}::uuid`);
  if (f?.idempotencyKeys) conds.push(`message ->> 'idempotencyKey' = any($${args.push(f.idempotencyKeys)}::text[])`);
  return { text: conds.length ? `where ${conds.join(' and ')}` : '', args };
}

/** Deletes the outbox rows of `queue` matching `filter` (any state). Returns how many. */
export async function purgeOutbox(queue: string, filter?: OutboxFilter): Promise<number> {
  const w = where(queue, undefined, filter);
  return (await adminSql(`delete from public.queue_outbox ${w.text} returning 1`, w.args)).length;
}

/** The outbox rows of `queue` (optionally in `state`), oldest first. */
export async function outboxRows(queue: string, state?: OutboxState | OutboxState[], filter?: OutboxFilter): Promise<OutboxRow[]> {
  const w = where(queue, state, filter);
  return adminSql<OutboxRow>(
    `select workspace_id::text workspace_id, id::text id, queue, message, job_id::text job_id, generation, available_at, state
     from public.queue_outbox ${w.text} order by created_at, id`,
    w.args,
  );
}

/** Live (pending or dispatched) messages of `queue`. */
export async function outboxDepth(queue: string, filter?: OutboxFilter): Promise<number> {
  const w = where(queue, ['pending', 'dispatched'], filter);
  return Number((await adminSql<{ n: string }>(`select count(*) n from public.queue_outbox ${w.text}`, w.args))[0].n);
}

/** Distinct queue names that have outbox rows. */
export async function queueNames(): Promise<string[]> {
  return (await adminSql<{ queue: string }>(`select distinct queue from public.queue_outbox order by 1`)).map((r) => r.queue);
}

/** Sends `message` (must carry `workspaceId`) through `private.queue_send`; returns the new outbox row id. */
export async function sendToOutbox(queue: string, message: Record<string, unknown>, opts: { delaySeconds?: number } = {}): Promise<string> {
  await adminSql(`select private.queue_send($1, $2::jsonb, $3::int)`, [queue, JSON.stringify(message), opts.delaySeconds ?? 0]);
  const rows = await adminSql<{ id: string }>(
    `select id::text id from public.queue_outbox where workspace_id = $1::uuid and queue = $2 order by created_at desc, id desc limit 1`,
    [message.workspaceId, queue],
  );
  return rows[0].id;
}

/** Dead letters (`public.dead_letters`) whose message carries one of `idempotencyKeys` (listener dead letters: `message.message.idempotencyKey`). */
export async function deadLetters(idempotencyKeys: string[]): Promise<{ queue: string; source_queue: string; message: Record<string, any>; error: string | null }[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return adminSql(`select queue, source_queue, message, error from public.dead_letters where message -> 'message' ->> 'idempotencyKey' = any($1::text[]) order by created_at, id`, [idempotencyKeys]);
}

export async function purgeDeadLetters(idempotencyKeys: string[]): Promise<void> {
  await adminSql(`delete from public.dead_letters where message -> 'message' ->> 'idempotencyKey' = any($1::text[])`, [idempotencyKeys]);
}

/**
 * What the repair sweep does for a delivery that never reported back (a crashed worker): rows of `queue` still `dispatched`
 * go back to `pending` under a new generation, due now (replaces pgmq's "vt passes, the claim reappears").
 */
export async function redeliverAbandoned(queue: string): Promise<number> {
  return (
    await adminSql(
      `update public.queue_outbox set state = 'pending', generation = generation + 1, available_at = now(), dispatched_at = null
       where queue = $1 and state = 'dispatched' returning 1`,
      [queue],
    )
  ).length;
}

/**
 * Makes `workspaceId` look `depth` messages deep on wb_jobs for `assertCapacity` (which counts live outbox rows): clears this
 * workspace's earlier filler, then inserts `depth` inert rows. They are `dispatched`, so `drainQueue` never claims them, and
 * carry kind `depth.filler`. `depth` 0 just clears.
 */
export async function setQueueDepth(workspaceId: string, depth: number): Promise<void> {
  await adminSql(`delete from public.queue_outbox where workspace_id = $1::uuid and message ->> 'kind' = 'depth.filler'`, [workspaceId]);
  if (depth > 0) {
    await adminSql(
      `insert into public.queue_outbox (workspace_id, queue, message, state, dispatched_at)
       select $1::uuid, 'wb_jobs', jsonb_build_object('kind', 'depth.filler', 'workspaceId', $1::text), 'dispatched', now() from generate_series(1, $2::int)`,
      [workspaceId, depth],
    );
  }
}

let originalPause: number | null = null;

/**
 * Over-pause on/off for one workspace without 100k rows: `on` lowers `QUEUE_DEPTH_PAUSE` on the app's JOBS_CONFIG to 5 and
 * seeds 6 filler rows (live leftovers of earlier tests only add to the depth); off clears the filler and restores the pause.
 * The lowered pause holds only while `on`, so the other tests in a file see the real threshold.
 */
export async function pauseWorkspace(app: INestApplication, workspaceId: string, on: boolean): Promise<void> {
  const cfg = app.get(JOBS_CONFIG) as { queueDepthPause: number };
  if (on) {
    originalPause ??= cfg.queueDepthPause;
    cfg.queueDepthPause = 5;
    await setQueueDepth(workspaceId, 6);
  } else {
    await setQueueDepth(workspaceId, 0);
    if (originalPause !== null) cfg.queueDepthPause = originalPause;
    originalPause = null;
  }
}
