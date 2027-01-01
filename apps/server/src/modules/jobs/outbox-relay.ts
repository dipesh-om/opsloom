import { type BeforeApplicationShutdown, Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { sql } from 'kysely';
import { Client } from 'pg';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { BullmqTransport, OUTBOX_QUEUES, type OutboxDispatch } from './bullmq-transport';
import { abortableSleep } from './abortable-sleep';

/** Rows claimed per queue per cycle (spec §6.5). */
export const RELAY_BATCH = 500;
/** A row due later than this stays in Postgres: Redis never holds long delays (§6.5). */
const RELAY_HORIZON_SECONDS = 60;
/** Fallback poll when no `wb_outbox` notification arrives. */
const RELAY_POLL_MS = 1000;

/**
 * Moves `public.queue_outbox` rows to BullMQ (spec §6.5). Active only in a process whose
 * `WORKER_MODE` runs the runner (`all` or `worker`); otherwise it is inert. Stateless: a crash before commit leaves rows `pending`; a crash after `addBulk` but before
 * commit re-adds the same `<id>-<generation>` job, which BullMQ ignores while it is retained.
 *
 * Wake-up: `LISTEN wb_outbox` on `DATABASE_URL_DIRECT` (LISTEN does not survive transaction pooling; best effort, absent
 * the URL only the poll runs) plus a `RELAY_POLL_MS` poll. The fairness cap and backpressure are Q4.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, BeforeApplicationShutdown {
  readonly #logger = new Logger('OutboxRelay');
  #abort: AbortController | null = null;
  #loop: Promise<void> | null = null;
  #wake: (() => void) | null = null;
  #listener: Client | null = null;

  constructor(
    private readonly db: DbService,
    @Inject(ENV) private readonly env: Env,
    private readonly transport: BullmqTransport,
  ) {}

  /** True when this process relays at all (worker mode). */
  get enabled(): boolean {
    return (this.env.WORKER_MODE === 'all' || this.env.WORKER_MODE === 'worker');
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    const abort = new AbortController();
    this.#abort = abort;
    this.#loop = this.#run(abort.signal);
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  async stop(): Promise<void> {
    this.#abort?.abort();
    this.#wake?.();
    await this.#loop;
    this.#loop = null;
    this.#abort = null;
    const l = this.#listener;
    this.#listener = null;
    await l?.end().catch(() => undefined);
  }

  /** Wakes the loop now (a `wb_outbox` notification, or a test). */
  wake(): void {
    this.#wake?.();
  }

  async #run(signal: AbortSignal): Promise<void> {
    await this.#listen(signal);
    while (!signal.aborted) {
      let moved = 0;
      try {
        moved = await this.relayOnce();
      } catch (err) {
        this.#logger.warn(`relay cycle failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (moved === 0 || signal.aborted) await this.#idle(signal);
    }
  }

  /** Sleeps until the poll interval ends, a wake-up arrives or `signal` aborts. */
  async #idle(signal: AbortSignal): Promise<void> {
    const woken = new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
    const nap = new AbortController();
    const onAbort = () => nap.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    await Promise.race([abortableSleep(RELAY_POLL_MS, nap.signal), woken]);
    nap.abort();
    signal.removeEventListener('abort', onAbort);
    this.#wake = null;
  }

  async #listen(signal: AbortSignal): Promise<void> {
    const url = this.env.DATABASE_URL_DIRECT;
    if (!url) return;
    try {
      const client = new Client({ connectionString: url });
      client.on('notification', () => this.wake());
      client.on('error', (err) => this.#logger.warn(`LISTEN connection lost (${err.message}); the poll continues`));
      await client.connect();
      if (signal.aborted) return void (await client.end());
      await client.query('LISTEN wb_outbox');
      this.#listener = client;
    } catch (err) {
      this.#logger.warn(`LISTEN wb_outbox unavailable (${err instanceof Error ? err.message : String(err)}); polling only`);
    }
  }

  /**
   * One pass over every outbox queue; returns the rows dispatched. Per queue, one short `withQueue` transaction: claim due
   * `pending` rows (`for update skip locked`, oldest first), `addBulk`, mark them `dispatched`, commit. A failed add rolls the
   * transaction back (rows stay `pending`); the error propagates after the other queues were tried.
   */
  async relayOnce(): Promise<number> {
    const transport = this.transport;
    let total = 0;
    let failure: unknown = null;
    for (const queue of OUTBOX_QUEUES) {
      try {
        total += await this.#relayQueue(transport, queue);
      } catch (err) {
        failure ??= err;
      }
    }
    if (failure) throw failure;
    return total;
  }

  async #relayQueue(transport: BullmqTransport, queue: string): Promise<number> {
    return this.db.withQueue(`outbox-relay:${queue}`, async (tx) => {
      // oldest first by (available_at, id); the per-workspace round-robin cap (Q4) is not applied yet
      const r = await sql<{ workspace_id: string; id: string; generation: number; message: unknown; delay_ms: number }>`
        select workspace_id::text workspace_id, id::text id, generation, message, delay_ms
        from private.queue_outbox_claim(${queue}::text, ${RELAY_HORIZON_SECONDS}::double precision, ${RELAY_BATCH}::int)`.execute(tx);
      if (r.rows.length === 0) return 0;
      const rows: OutboxDispatch[] = r.rows.map((row) => ({
        workspaceId: row.workspace_id,
        id: row.id,
        queue,
        generation: row.generation,
        message: row.message,
        delayMs: row.delay_ms,
      }));
      await transport.addBulk(queue, rows); // a throw rolls the claim back
      await sql`
        select private.queue_outbox_mark_dispatched(${rows.map((x) => x.workspaceId)}::uuid[], ${rows.map((x) => x.id)}::uuid[],
                                                    ${rows.map((x) => x.generation)}::int[])`.execute(tx);
      return rows.length;
    });
  }
}
