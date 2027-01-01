import { Injectable, Optional } from '@nestjs/common';
import { MemBuckets } from '../../common/http/mem-buckets';
import { ipKey } from '../inflow/webhook/ip-limiter';

/** Per client address and process-wide lookups per minute for the public login lookup. */
export const LOGIN_BRANDING_IP_PER_MINUTE = 60;
export const LOGIN_BRANDING_GLOBAL_PER_MINUTE = 1200;

/**
 * In-process token buckets for `GET /v1/branding/login`, checked before any database access (the convention for public
 * routes: `RateLimitGuard` passes routes with no workspace): one bucket per client address (`ipKey`: IPv6 by /64) and one
 * global bucket, so slugs cannot be enumerated at full speed. State is per process, like the inflow webhook limiter; the
 * deployment still needs a proxy rate limit in front.
 */
@Injectable()
export class LoginBrandingLimiter {
  readonly #ips: MemBuckets;
  readonly #global: MemBuckets;
  now: () => number = Date.now; // replaced in tests

  constructor(@Optional() limits?: { perIp: number; global: number }) {
    this.#ips = new MemBuckets(limits?.perIp ?? LOGIN_BRANDING_IP_PER_MINUTE, () => this.now());
    this.#global = new MemBuckets(limits?.global ?? LOGIN_BRANDING_GLOBAL_PER_MINUTE, () => this.now(), 1);
  }

  /** Null when allowed, else the seconds to wait. Nothing is spent unless both buckets have a token. */
  take(address: string): number | null {
    const ip = ipKey(address);
    const wait = this.#global.peek('global') ?? this.#ips.peek(ip);
    if (wait !== null) return wait;
    this.#global.take('global');
    this.#ips.take(ip);
    return null;
  }
}
