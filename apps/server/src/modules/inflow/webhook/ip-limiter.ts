import { isIPv6 } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { MemBuckets } from '../../../common/http/mem-buckets';
import { DEFAULT_WEBHOOK_IP_PER_MINUTE, InflowLimits, type InflowLimitValues } from '../runtime/http';

/**
 * The bucket key of a client address: an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is its IPv4 address, any other IPv6
 * address is its /64 prefix (one subscriber holds a whole /64, so per-address keys would be free to rotate).
 */
export function ipKey(ip: string): string {
  const bare = ip.split('%')[0]!; // a zone id (`fe80::1%eth0`) is not part of the address
  if (!isIPv6(bare)) return ip;
  let addr = bare.toLowerCase();
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr);
  if (tail) {
    const o = tail[1]!.split('.').map(Number);
    addr = addr.slice(0, -tail[1]!.length) + ((o[0]! << 8) | o[1]!).toString(16) + ':' + ((o[2]! << 8) | o[3]!).toString(16);
  }
  const [head, rest = ''] = addr.split('::');
  const h = head ? head.split(':') : [];
  const r = rest ? rest.split(':') : [];
  const groups = addr.includes('::') ? [...h, ...Array(8 - h.length - r.length).fill('0'), ...r] : h;
  const n = groups.map((g) => parseInt(g, 16));
  // IPv4-mapped (`0:0:0:0:0:ffff:a.b.c.d` in any spelling): the IPv4 address
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** The global bucket is this many times the per-IP one. */
const GLOBAL_FACTOR = 20;

/**
 * In-process token buckets for the public webhook route, checked BEFORE any database access so an anonymous caller
 * cannot turn requests into queries: one bucket per client IP (`InflowLimits.webhookIpPerMinute`, default 600/min) and
 * one global bucket (20x that); the default is never below the per-sync rate the endpoint advertises. Addresses are
 * keyed by `ipKey` (IPv6 by /64). The caller must validate the sync id format first, so a malformed request spends
 * nothing. The per-IP map is bounded (`MAX_TRACKED_KEYS`): when full, idle (refilled) entries go
 * first, then the oldest. State is per server process; the deployment should also put a proxy or WAF rate limit in front
 * and list the proxy in `IDENTITY_TRUSTED_PROXIES`: Express `trust proxy` (`setup.ts`) then makes `req.ip` the real client
 * (default: loopback only, so behind any other proxy every request appears to come from the proxy's address).
 */
@Injectable()
export class InflowWebhookIpLimiter {
  readonly #ips: MemBuckets;
  readonly #global: MemBuckets;
  /** Replaced in tests. */
  now: () => number = Date.now;

  constructor(@Inject(InflowLimits) limits: InflowLimitValues) {
    const perMinute = limits.webhookIpPerMinute ?? DEFAULT_WEBHOOK_IP_PER_MINUTE;
    this.#ips = new MemBuckets(perMinute, () => this.now());
    this.#global = new MemBuckets(perMinute * GLOBAL_FACTOR, () => this.now(), 1);
  }

  /** Null when allowed, else the seconds to wait (at least 1). Nothing is spent unless both buckets have a token. */
  take(address: string): number | null {
    const ip = ipKey(address);
    const wait = this.#global.peek('global') ?? this.#ips.peek(ip);
    if (wait !== null) return wait;
    this.#global.take('global');
    this.#ips.take(ip);
    return null;
  }

  get size(): number {
    return this.#ips.size;
  }
}
