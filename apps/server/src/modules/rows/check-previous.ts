// Row checks that read the previous values of the row (PLAT-ROWCHECK-PREVIOUS): which checks `RowWriter.write` evaluates on a write, and
// which issues the row keeps. Pure; the writer wires it. A check that reads `previous` answers "was a column changed by this write", so it
// is evaluated only on an insert or when a column it reads through `previous` is in the write's changed set. Otherwise it is skipped and
// its stored issue is kept as stored: evaluating it on an unrelated edit would find the previous value equal to the new one and wipe an
// issue the write that changed the column recorded.
import type { RowCheck, RuleIssue } from '@wb/types';

/** The columns each check reads through a `{ previous }` input, by check key (a check without one is absent). Read straight from `inputs`: a previous source is never auto-mapped by name. */
export function previousReadsOf(checks: readonly RowCheck[]): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const c of checks) {
    const cols = new Set<string>();
    for (const src of Object.values(c.inputs ?? {})) if ('previous' in src) cols.add(src.previous);
    if (cols.size > 0) out.set(c.key, cols);
  }
  return out;
}

/** Every column some check reads through `previous`: the only previous values the writer builds. */
export function previousColumnsOf(reads: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  return new Set([...reads.values()].flatMap((s) => [...s]));
}

/**
 * The checks this write does not evaluate: every check that reads `previous` when the write is a recompute (a change by the system is not
 * a user's change), or an update that changes none of the columns it reads through `previous`. `changed` is the changed cells plus the
 * changed calculated cells, as column keys.
 */
export function skippedChecks(a: { reads: ReadonlyMap<string, ReadonlySet<string>>; mode: 'insert' | 'update'; origin: string; changed: ReadonlySet<string> }): Set<string> {
  const out = new Set<string>();
  if (a.mode === 'insert') return out;
  for (const [key, cols] of a.reads) {
    if (a.origin === 'recompute' || ![...cols].some((k) => a.changed.has(k))) out.add(key);
  }
  return out;
}

/** What makes two check issues "the same finding": the time it was found is not part of it. */
export const checkIssueId = (i: RuleIssue): string => JSON.stringify([i.key, i.code, i.message, i.severity ?? null, [...(i.columns ?? [])].sort()]);

/**
 * The check issues of the row after a write, in the order of the table's checks. A skipped check keeps its stored issue untouched; an
 * evaluated one is replaced by this run's (`fresh`), an identical earlier one keeping the time it was found. The stored issue of a check
 * that no longer exists is dropped.
 */
export function checkIssuesOf(checks: readonly RowCheck[], skip: ReadonlySet<string>, stored: readonly RuleIssue[], fresh: readonly RuleIssue[]): RuleIssue[] {
  const before = stored.filter((i) => i.kind === 'check');
  const earlier = new Map(before.map((i) => [checkIssueId(i), i]));
  const out: RuleIssue[] = [];
  for (const c of checks) {
    if (skip.has(c.key)) out.push(...before.filter((i) => i.key === c.key));
    else out.push(...fresh.filter((i) => i.key === c.key).map((i) => earlier.get(checkIssueId(i)) ?? i));
  }
  return out;
}
