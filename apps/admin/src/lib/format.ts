const NF = new Intl.NumberFormat("en-US");

export function formatCount(n: number): string {
  return NF.format(n);
}

/** A quota of 0 means unlimited. */
export function formatUsage(used: number, limit: number): string {
  return limit === 0 ? `${formatCount(used)} / unlimited` : `${formatCount(used)} / ${formatCount(limit)}`;
}

export function usageRatio(used: number, limit: number): number | null {
  return limit === 0 ? null : used / limit;
}

/** Seconds as the largest whole unit: 45s, 2m, 2h, 2d. */
export function formatAge(seconds: number | null): string {
  if (seconds === null) return "-";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export function formatRelative(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const diff = Math.round((t - now.getTime()) / 1000);
  const abs = Math.abs(diff);
  if (abs < 60) return "just now";
  const age = formatAge(abs);
  return diff < 0 ? `${age} ago` : `in ${age}`;
}

/** `2026-10-04 09:05 UTC` (UTC so the server and the browser render the same text). */
export function formatDateTime(iso: string | null): string {
  if (!iso) return "-";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  return `${t.toISOString().slice(0, 10)} ${t.toISOString().slice(11, 16)} UTC`;
}
