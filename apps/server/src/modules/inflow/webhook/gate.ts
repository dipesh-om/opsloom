import { Inject, Injectable } from '@nestjs/common';
import { ENV, type Env } from '../../../config/env';
import { DEFAULT_WEBHOOK_WORKSPACE_CONCURRENCY, InflowLimits, type InflowLimitValues } from '../runtime/http';

/**
 * In-process concurrency gate for the webhook transaction (Task 13, security review): at most
 * `webhookWorkspaceConcurrency` (default 4) per workspace and `webhookGlobalConcurrency` (default
 * max(2, floor(DB_POOL_MAX / 4))) per process hold a pooled connection for the upsert at once, so one tenant's many
 * syncs cannot drain the pool. It never waits: a full gate answers 503 `queue_backpressure` with Retry-After.
 */
@Injectable()
export class InflowWebhookGate {
  readonly #perWs: number;
  readonly #global: number;
  readonly #byWs = new Map<string, number>();
  #total = 0;

  constructor(
    @Inject(InflowLimits) limits: InflowLimitValues,
    @Inject(ENV) env: Pick<Env, 'DB_POOL_MAX'>,
  ) {
    this.#perWs = limits.webhookWorkspaceConcurrency ?? DEFAULT_WEBHOOK_WORKSPACE_CONCURRENCY;
    this.#global = limits.webhookGlobalConcurrency ?? Math.max(2, Math.floor(env.DB_POOL_MAX / 4));
  }

  /** A release function (call it exactly once, in `finally`), or null when the gate is full. */
  tryAcquire(ws: string): (() => void) | null {
    const n = this.#byWs.get(ws) ?? 0;
    if (n >= this.#perWs || this.#total >= this.#global) return null;
    this.#byWs.set(ws, n + 1);
    this.#total += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#total -= 1;
      const left = (this.#byWs.get(ws) ?? 1) - 1;
      if (left <= 0) this.#byWs.delete(ws);
      else this.#byWs.set(ws, left);
    };
  }

  get active(): number {
    return this.#total;
  }
}
