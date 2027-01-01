/** A version of a workflow as the fallback choice sees it (LIM-UNPUBLISH spec §5.1). */
export interface FallbackCandidate {
  id: string;
  version: number;
  status: string;
  publishedAt: string | null;
}

/**
 * The version an unpublish falls back to: the highest `version` below the retired one that is `archived` and was published once
 * (`publishedAt` set). `retired`, `draft` and never-published rows are never candidates. Null when there is none.
 */
export function pickFallback(versions: readonly FallbackCandidate[], retiredVersion: number): { id: string; version: number } | null {
  let best: FallbackCandidate | null = null;
  for (const c of versions) {
    if (c.status !== 'archived' || c.publishedAt === null || c.version >= retiredVersion) continue;
    if (best === null || c.version > best.version) best = c;
  }
  return best ? { id: best.id, version: best.version } : null;
}

/**
 * The gate `open_run_states` (spec §5.3): every state key of every version that has an open run must exist in the fallback, so the status
 * column's options (which follow the fallback) stay a superset of what open runs can occupy. Returns the keys that would be lost, sorted.
 */
export function missingStateKeys(openRunVersionStateKeys: readonly (readonly string[])[], fallbackStateKeys: readonly string[]): string[] {
  const have = new Set(fallbackStateKeys);
  const lost = new Set<string>();
  for (const keys of openRunVersionStateKeys) for (const k of keys) if (!have.has(k)) lost.add(k);
  return [...lost].sort();
}
