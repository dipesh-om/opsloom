import { Injectable } from '@nestjs/common';
import { MemBuckets } from '../../../common/http/mem-buckets';
import { ipKey } from '../../inflow/webhook/ip-limiter';

// Track H Task 7: the pre-authentication throttles of the payments webhook (in-process, no database).
//
// Junk from anyone who knows the URL must never block a valid delivery, so:
//   * `flood` is a CHEAP per-IP bucket that every request takes from; its rate is far above any provider's delivery rate
//     (it only exists to stop one address turning requests into queries).
//   * Verification ALWAYS runs. The two FAILURE buckets (per connector, per IP) are charged only AFTER a signature failed.
//     A request whose signature is valid is never refused for a bucket's sake; a failing request only gets 429 (with
//     Retry-After) instead of 401 once its buckets are empty.
// This differs from Track D's invoker webhook (take first, refund on success): that one would refuse a valid sender whenever
// the bucket is empty.
// KNOWN LIMITS (an open risk shared with Inflow's webhook, the design is deliberately unchanged): state is PER PROCESS, so N
// processes allow N times the rate; there is NO global cap across addresses (a flood from many addresses is not throttled here);
// and the per-IP key is `req.ip`, which Express `trust proxy` (`setup.ts`, `IDENTITY_TRUSTED_PROXIES`, default loopback) resolves;
// behind a proxy that is not listed every request appears to come from the proxy. Run an edge rate limit in front.

export const FLOOD_PER_MINUTE = 3000;
const BAD_PER_CONNECTOR_PER_MINUTE = 60;
const BAD_PER_IP_PER_MINUTE = 60;

@Injectable()
export class PaymentsWebhookLimiter {
  /** Replaced in tests. */
  now: () => number = Date.now;
  #flood = new MemBuckets(FLOOD_PER_MINUTE, () => this.now());
  readonly #badConnector = new MemBuckets(BAD_PER_CONNECTOR_PER_MINUTE, () => this.now());
  readonly #badIp = new MemBuckets(BAD_PER_IP_PER_MINUTE, () => this.now());

  /** Every request, before any database access. Null when allowed, else the seconds to wait. */
  flood(address: string): number | null {
    return this.#flood.take(ipKey(address));
  }

  /** A signature failed: charge both failure buckets. Returns the seconds to wait when either was already empty (answer 429), else null (answer 401). */
  failed(address: string, connectorId: string): number | null {
    const ip = ipKey(address);
    const waits = [this.#badConnector.peek(connectorId), this.#badIp.peek(ip)].filter((w): w is number => w !== null);
    this.#badConnector.charge(connectorId);
    this.#badIp.charge(ip);
    return waits.length > 0 ? Math.max(...waits) : null;
  }

  /** Replaces the flood bucket with one of another rate (tests). */
  useFloodLimit(perMinute: number): void {
    this.#flood = new MemBuckets(perMinute, () => this.now());
  }

  /** Forgets every bucket (tests). */
  reset(): void {
    this.#flood.clear();
    this.#badConnector.clear();
    this.#badIp.clear();
  }

  get tracked(): number {
    return this.#flood.size + this.#badConnector.size + this.#badIp.size;
  }
}
