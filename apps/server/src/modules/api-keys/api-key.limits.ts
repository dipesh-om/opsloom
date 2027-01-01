import { isIP } from 'node:net';
import { ipKey } from '../inflow/webhook/ip-limiter';

/** Sets `key` as the most recent entry and drops the oldest ones beyond `max` (Map order is insertion order; a hit re-inserts). */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}

/** Marks a hit as the most recently used entry. */
export function touchEntry<K, V>(map: Map<K, V>, key: K): V | undefined {
  const v = map.get(key);
  if (v !== undefined) {
    map.delete(key);
    map.set(key, v);
  }
  return v;
}

interface Bucket {
  tokens: number;
  at: number;
}

const refill = (b: Bucket, capacity: number, perMs: number, now: number): void => {
  b.tokens = Math.min(capacity, b.tokens + Math.max(0, now - b.at) * perMs);
  b.at = now;
};

/** In-process token bucket (one process-wide budget). */
export class TokenBucket {
  readonly #b: Bucket;
  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {
    this.#b = { tokens: capacity, at: Number.NaN };
  }

  take(now: number): boolean {
    if (Number.isNaN(this.#b.at)) this.#b.at = now;
    refill(this.#b, this.capacity, this.refillPerSecond / 1000, now);
    if (this.#b.tokens < 1) return false;
    this.#b.tokens -= 1;
    return true;
  }
}

/** The bucket key of a client address, or undefined when there is no parseable IP (empty, missing, junk): such callers are not limited per address, so they cannot all collapse into one shared bucket. */
function usableKey(address: string | undefined): string | undefined {
  const a = typeof address === 'string' ? address.trim() : '';
  if (a === '' || isIP(a.split('%')[0]!) === 0) return undefined;
  return ipKey(a);
}

/**
 * Failed-authentication budget per client address, in process, no database. `allowed` only looks (a valid key is never
 * charged); `fail` charges one token. Addresses are keyed by `ipKey` (IPv6 by /64). The map is bounded and evicts the
 * least recently seen address first.
 */
export class IpFailureLimiter {
  readonly #ips = new Map<string, Bucket>();
  constructor(
    private readonly capacity: number,
    private readonly perMinute: number,
    private readonly maxTracked: number,
  ) {}

  allowed(address: string | undefined, now: number): boolean {
    const key = usableKey(address);
    if (key === undefined) return true; // no usable client address: the per-address check is skipped, never a shared bucket
    const b = this.#ips.get(key);
    if (!b) return true;
    refill(b, this.capacity, this.perMinute / 60_000, now);
    return b.tokens >= 1;
  }

  fail(address: string | undefined, now: number): void {
    const k = usableKey(address);
    if (k === undefined) return;
    const b = this.#ips.get(k) ?? { tokens: this.capacity, at: now };
    refill(b, this.capacity, this.perMinute / 60_000, now);
    b.tokens -= 1;
    setBounded(this.#ips, k, b, this.maxTracked);
  }
}
