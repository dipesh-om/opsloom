import { isIP } from 'node:net';

const DEFAULT = ['127.0.0.1', '::1'];

/**
 * Problems with a comma-separated `IDENTITY_TRUSTED_PROXIES` value; empty when it is valid (or unset). Rejected: malformed
 * entries, `/0` prefixes (would trust every IP) and entries with a zone id (`%`).
 */
export function trustedProxyProblems(list: string | undefined): string[] {
  const out: string[] = [];
  for (const item of split(list)) {
    const [addr, prefix, ...rest] = item.split('/');
    if (item.includes('%')) { out.push(item); continue; } // zone ids (fe80::1%eth0): isIP accepts them but proxy-addr does not match them as intended
    const fam = isIP(addr);
    const max = fam === 4 ? 32 : 128;
    if (!fam || rest.length > 0 || (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && Number(prefix) <= max))) out.push(item);
    else if (prefix !== undefined && Number(prefix) === 0) out.push(item); // a /0 range trusts every address, so any client could spoof x-forwarded-for
  }
  return out;
}

const split = (list: string | undefined): string[] => (list ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * The value for Express `trust proxy` (proxy-addr): the configured addresses and CIDR ranges, or loopback only when none
 * are set (the same default as before). Throws on an invalid entry.
 */
export function trustProxySetting(list: string | undefined): string[] {
  const bad = trustedProxyProblems(list);
  if (bad.length > 0) throw new Error(`invalid trusted proxy entries in IDENTITY_TRUSTED_PROXIES (IPs or CIDR ranges expected; /0 prefixes and zone ids (%) are not allowed): ${bad.join(', ')}`);
  const items = split(list);
  return items.length > 0 ? items : DEFAULT;
}
