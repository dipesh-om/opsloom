// In-process token buckets keyed by string (public webhook throttles: inflow's per-IP + global, payments' flood + failure
// buckets). State is per process. The map is bounded: when a new key arrives at the limit, idle (fully refilled) entries
// go first, then the least recently used (Map order is recency order).

interface Bucket {
  tokens: number;
  at: number;
}

export const MAX_TRACKED_KEYS = 10_000;

export class MemBuckets {
  readonly #m = new Map<string, Bucket>();
  constructor(
    readonly perMinute: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys: number = MAX_TRACKED_KEYS,
  ) {}

  /** Seconds to wait when empty; null when a token was taken (`take`) or is available (`peek`). */
  #at(key: string, spend: boolean): number | null {
    const t = this.now();
    let b = this.#m.get(key);
    if (b === undefined) {
      this.#evictIfFull(t);
      b = { tokens: this.perMinute, at: t };
    } else {
      this.#m.delete(key); // re-insert: Map order is recency order, so the oldest entry is first
    }
    b.tokens = Math.min(this.perMinute, b.tokens + (Math.max(0, t - b.at) * this.perMinute) / 60_000);
    b.at = t;
    this.#m.set(key, b);
    if (b.tokens < 1) return Math.max(1, Math.ceil(((1 - b.tokens) * 60) / this.perMinute));
    if (spend) b.tokens -= 1;
    return null;
  }

  take(key: string): number | null {
    return this.#at(key, true);
  }

  peek(key: string): number | null {
    return this.#at(key, false);
  }

  /** Spends one token even when empty (the bucket may go negative, up to one minute's worth): a flood stays throttled. */
  charge(key: string): void {
    const t = this.now();
    this.#at(key, false);
    const b = this.#m.get(key)!;
    b.tokens = Math.max(-this.perMinute, b.tokens - 1);
    b.at = t;
  }

  get size(): number {
    return this.#m.size;
  }

  clear(): void {
    this.#m.clear();
  }

  #evictIfFull(t: number): void {
    if (this.#m.size < this.maxKeys) return;
    for (const [k, b] of this.#m) {
      if (b.tokens + (Math.max(0, t - b.at) * this.perMinute) / 60_000 >= this.perMinute) this.#m.delete(k);
    }
    if (this.#m.size >= this.maxKeys) this.#m.delete(this.#m.keys().next().value as string);
  }
}
