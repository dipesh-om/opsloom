/** A Postgres WAL position `X/Y` (two hex halves of a 64-bit value). */
const LSN_RE = /^([0-9A-F]{1,8})\/([0-9A-F]{1,8})$/i;

/** The 64-bit position of an `X/Y` LSN, or null when malformed. LSNs are never compared as strings. */
export function lsnValue(lsn: string): bigint | null {
  const m = LSN_RE.exec(lsn);
  return m ? (BigInt(`0x${m[1]}`) << 32n) | BigInt(`0x${m[2]}`) : null;
}

/** The later of two LSNs (a malformed or missing one loses). */
export function maxLsn(a: string | null | undefined, b: string | null | undefined): string | null {
  const va = a ? lsnValue(a) : null;
  const vb = b ? lsnValue(b) : null;
  if (va === null) return vb === null ? null : (b as string);
  if (vb === null) return a as string;
  return vb > va ? (b as string) : (a as string);
}
