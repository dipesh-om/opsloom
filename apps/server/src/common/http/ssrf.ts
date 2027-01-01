// SSRF guard for outbound HTTP (integrations, Inflow, connector/webhook jobs; spec §2.10 Security), ported
// unchanged from v2 main:packages/core/src/server/integrations/ssrf.ts: only https (http too when private
// addresses are allowed, as in local dev), and never private / loopback / link-local / metadata
// addresses unless INTEGRATIONS_ALLOW_PRIVATE=true. The check runs on every resolved address at
// connection time (see guardedLookup), so DNS rebinding between check and connect doesn't help.
// Cloud metadata endpoints stay blocked even when private addresses are allowed.
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';

export class BlockedRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedRequestError';
  }
}

export type GuardOptions = { allowPrivate: boolean };

/** Guard options from the environment: private targets only when INTEGRATIONS_ALLOW_PRIVATE is exactly true. */
export function guardOptionsFromEnv(env: { INTEGRATIONS_ALLOW_PRIVATE?: string | boolean | undefined }): GuardOptions {
  const v = env.INTEGRATIONS_ALLOW_PRIVATE;
  return { allowPrivate: v === true || v === 'true' };
}

/**
 * inet_aton-style IPv4 parsing: 1–4 parts, each decimal, octal (leading 0) or hex (0x), where the last
 * part fills the remaining bytes ('127.1', '2130706433', '0x7f.0.0.1', '0177.0.0.1'). Returns the
 * 32-bit value, or null when the text isn't such an address.
 */
export function parseIPv4Loose(host: string): number | null {
  if (!/^[0-9a-fx.]+$/i.test(host)) return null;
  const raw = host.endsWith('.') ? host.slice(0, -1) : host;
  const parts = raw.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (p === '') return null;
    let n: number;
    if (/^0x[0-9a-f]*$/i.test(p)) n = p.length === 2 ? 0 : parseInt(p.slice(2), 16);
    else if (/^0[0-7]*$/.test(p)) n = p.length === 1 ? 0 : parseInt(p.slice(1), 8);
    else if (/^[1-9][0-9]*$/.test(p)) n = parseInt(p, 10);
    else return null;
    if (!Number.isFinite(n)) return null;
    nums.push(n);
  }
  const last = nums.pop() as number;
  if (nums.some((n) => n > 255)) return null;
  const lastMax = 2 ** (8 * (4 - nums.length)) - 1;
  if (last > lastMax) return null;
  let value = 0;
  nums.forEach((n, i) => {
    value += n * 2 ** (8 * (3 - i));
  });
  return value + last;
}

function ipv4Text(v: number): string {
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.');
}

/** Parses an IPv6 address (optionally bracketed, with an embedded IPv4 tail) into 8 hextets. */
export function parseIPv6(text: string): number[] | null {
  let s = text.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (isIP(s) !== 6) return null;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  const lastPart = s.slice(lastColon + 1);
  if (lastPart.includes('.')) {
    const v4 = parseIPv4Loose(lastPart);
    if (v4 === null) return null;
    tail = [v4 >>> 16, v4 & 0xffff];
    s = s.slice(0, lastColon + 1) + '0:0';
  }
  const [head, rest] = s.split('::') as [string, string | undefined];
  const h = head ? head.split(':').filter((x) => x !== '') : [];
  const r = rest !== undefined ? rest.split(':').filter((x) => x !== '') : [];
  const fill = rest !== undefined ? 8 - h.length - r.length : 0;
  const all = [...h, ...Array(Math.max(fill, 0)).fill('0'), ...r].map((x) => parseInt(x, 16));
  if (all.length !== 8 || all.some((x) => !Number.isFinite(x) || x < 0 || x > 0xffff)) return null;
  if (tail.length) {
    all[6] = tail[0];
    all[7] = tail[1];
  }
  return all;
}

type Range = [base: number, bits: number];

// Private, loopback, link-local, CGNAT, documentation, benchmarking, multicast and reserved IPv4.
const PRIVATE_V4: Range[] = [
  [0x00000000, 8], // 0.0.0.0/8 ('this network'; 0.0.0.0 reaches localhost on Linux)
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 CGNAT
  [0x7f000000, 8], // 127/8 loopback
  [0xa9fe0000, 16], // 169.254/16 link-local (cloud metadata lives here)
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24 IETF
  [0xc0000200, 24], // 192.0.2/24 TEST-NET-1
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15 benchmarking
  [0xc6336400, 24], // 198.51.100/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113/24 TEST-NET-3
  [0xe0000000, 4], // 224/4 multicast
  [0xf0000000, 4], // 240/4 reserved + broadcast
];

const METADATA_V4 = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200']);
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data']);

function inV4(v: number, [base, bits]: Range): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((v & mask) >>> 0) === ((base & mask) >>> 0);
}

function v4Blocked(v: number, opts: GuardOptions): string | null {
  const text = ipv4Text(v);
  if (METADATA_V4.has(text)) return `metadata address ${text}`;
  if (!opts.allowPrivate && PRIVATE_V4.some((r) => inV4(v, r))) return `private address ${text}`;
  return null;
}

function v6Blocked(h: number[], opts: GuardOptions): string | null {
  const text = h.map((x) => x.toString(16)).join(':');
  // Embedded IPv4: ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible), 64:ff9b::a.b.c.d (NAT64),
  // 2002:AABB:CCDD:: (6to4).
  const v4 = (hi: number, lo: number) => ((hi << 16) >>> 0) + lo;
  const zeros5 = h.slice(0, 5).every((x) => x === 0);
  if (zeros5 && (h[5] === 0xffff || h[5] === 0) && !(h[5] === 0 && h[6] === 0 && h[7] <= 1)) {
    return v4Blocked(v4(h[6], h[7]), opts);
  }
  // ::ffff:0:a.b.c.d (IPv4-translated, SIIT).
  if (h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0) return v4Blocked(v4(h[6], h[7]), opts);
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return v4Blocked(v4(h[6], h[7]), opts);
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215): the IPv4 sits at /96 or, with a /48 prefix, around the u-octet.
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) {
    const r = v4Blocked(v4(h[6], h[7]), opts) ?? v4Blocked(v4(h[3], ((h[4] & 0xff) << 8) | (h[5] >>> 8)), opts);
    if (r) return r;
    if (!opts.allowPrivate) return `local-use NAT64 address ${text}`;
  }
  if (h[0] === 0x2002) {
    const r = v4Blocked(v4(h[1], h[2]), opts);
    if (r) return r;
  }
  if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h.slice(2, 7).every((x) => x === 0) && h[7] === 0x254) {
    return `metadata address ${text}`; // AWS IMDS over IPv6
  }
  if (opts.allowPrivate) return null;
  if (h.every((x) => x === 0)) return 'unspecified address ::';
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return 'loopback address ::1';
  if ((h[0] & 0xfe00) === 0xfc00) return `unique-local address ${text}`; // fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return `link-local address ${text}`; // fe80::/10
  if ((h[0] & 0xffc0) === 0xfec0) return `site-local address ${text}`; // fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return `multicast address ${text}`; // ff00::/8
  if (h[0] === 0x2001 && h[1] === 0x0db8) return `documentation address ${text}`; // 2001:db8::/32
  if (h[0] === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return `discard address ${text}`; // 100::/64
  return null;
}

/** Why an IP address may not be called (null when it may). Accepts IPv4 (incl. inet_aton forms) and IPv6. */
export function blockedAddressReason(address: string, opts: GuardOptions): string | null {
  const a = address.trim();
  const v6 = a.includes(':') ? parseIPv6(a) : null;
  if (v6) return v6Blocked(v6, opts);
  const v4 = parseIPv4Loose(a);
  if (v4 !== null) return v4Blocked(v4, opts);
  return `not an IP address: ${a}`;
}

export function isBlockedAddress(address: string, opts: GuardOptions): boolean {
  return blockedAddressReason(address, opts) !== null;
}

/**
 * Checks a URL before any connection: scheme (https; http only with allowPrivate), no credentials,
 * no metadata host names, and IP-literal hosts (in any notation) against the blocked ranges.
 * Host names are checked again when they resolve (guardedLookup).
 */
export function checkUrl(raw: string, opts: GuardOptions): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedRequestError('Invalid URL');
  }
  if (url.protocol !== 'https:' && !(opts.allowPrivate && url.protocol === 'http:')) {
    throw new BlockedRequestError(`Only https URLs are allowed (got ${url.protocol.replace(':', '')})`);
  }
  if (url.username || url.password) throw new BlockedRequestError('URLs with credentials are not allowed');
  // Every trailing dot goes ('localhost..' and 'metadata.google.internal..' name the same hosts).
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) throw new BlockedRequestError('Missing host');
  if (METADATA_HOSTS.has(host)) throw new BlockedRequestError(`Blocked host ${host}`);
  const literal = host.startsWith('[') ? host.slice(1, -1) : host;
  if (isIP(literal) || parseIPv4Loose(literal) !== null) {
    const reason = blockedAddressReason(literal, opts);
    if (reason) throw new BlockedRequestError(`Blocked ${reason}`);
  } else if (!opts.allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal'))) {
    throw new BlockedRequestError(`Blocked host ${host}`);
  }
  return url;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
export type LookupFn = (hostname: string, options: { all?: boolean; family?: number }, cb: LookupCallback) => void;

/**
 * A `lookup` for node:http(s) that resolves the host and refuses to connect when any resolved address
 * is blocked. Used as the socket's lookup, so the checked address is the one connected to.
 */
export function guardedLookup(opts: GuardOptions, resolver: LookupFn = dnsLookup as unknown as LookupFn) {
  return (hostname: string, options: { all?: boolean; family?: number }, cb: LookupCallback) => {
    resolver(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return cb(err, options.all ? [] : '', undefined);
      const list = (Array.isArray(addresses) ? addresses : [{ address: addresses, family: 4 }]) as LookupAddress[];
      if (list.length === 0) return cb(new BlockedRequestError(`No address for ${hostname}`), options.all ? [] : '');
      for (const a of list) {
        const reason = blockedAddressReason(a.address, opts);
        if (reason) return cb(new BlockedRequestError(`Blocked ${reason} (${hostname})`), options.all ? [] : '');
      }
      if (options.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
}

/** Resolves a host name and throws when any address is blocked (used by tests and the test console). */
export async function assertPublicHost(hostname: string, opts: GuardOptions, resolver?: LookupFn): Promise<string[]> {
  const lookup = guardedLookup(opts, resolver);
  return new Promise((resolve, reject) => {
    lookup(hostname, { all: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve((addresses as LookupAddress[]).map((a) => a.address));
    });
  });
}
