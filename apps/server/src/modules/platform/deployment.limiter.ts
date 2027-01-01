import { Injectable, Optional } from '@nestjs/common';
import { MemBuckets } from '../../common/http/mem-buckets';
import { ipKey } from '../inflow/webhook/ip-limiter';

/** Requests per client address and minute for the public deployment role. */
export const DEPLOYMENT_IP_PER_MINUTE = 60;

/**
 * In-process per-address token bucket for `GET /v1/platform/deployment`, checked first (the convention for public routes:
 * `RateLimitGuard` passes routes with no workspace). `ipKey` groups IPv6 by /64. State is per process; the deployment still needs a proxy limit.
 */
@Injectable()
export class DeploymentLimiter {
  readonly #ips: MemBuckets;
  now: () => number = Date.now; // replaced in tests

  constructor(@Optional() limits?: { perIp: number }) {
    this.#ips = new MemBuckets(limits?.perIp ?? DEPLOYMENT_IP_PER_MINUTE, () => this.now());
  }

  /** Null when allowed, else the seconds to wait. */
  take(address: string): number | null {
    return this.#ips.take(ipKey(address));
  }
}
