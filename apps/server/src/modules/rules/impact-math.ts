// The arithmetic of a dry run (Track R Task 27): what changed between the version in force and the draft.
import { Dec } from '@wb/logic';
import type { RuleImpactDTO } from '@wb/types';
import { asDec, sameValue } from './calc-eval';

export const IMPACT_LARGEST = 20;
export const IMPACT_MAX_ERRORS = 50;
const IMPACT_MAX_MOVES = 200;

/** One evaluated row (or sample): both sides ran without errors, or `error` says why the row is not compared. */
export interface ImpactItem {
  rowId: string | null;
  index: number | null;
  before: unknown;
  after: unknown;
  error?: string;
}

type Largest = RuleImpactDTO['largest'][number];

/**
 * Totals the items. Numeric outputs: `totalChange` sums after - before over rows where both sides are numbers, `largest`
 * lists the 20 biggest absolute changes (a change from or to empty has a null delta and sorts last). Other outputs:
 * `moves` counts rows by (from, to). A row with an error is reported once in `errors` (distinct messages, at most 50)
 * and is not compared. `sampled` and `evaluated` come from the caller.
 */
export function summarizeImpact(items: readonly ImpactItem[], opts: { numeric: boolean; sampled: boolean; outputType: RuleImpactDTO['outputType'] }): RuleImpactDTO {
  let changed = 0;
  let total = Dec.ZERO;
  const changes: Largest[] = [];
  const moves = new Map<string, { from: unknown; to: unknown; count: number }>();
  const errors: RuleImpactDTO['errors'] = [];
  const seen = new Set<string>();
  for (const it of items) {
    if (it.error !== undefined) {
      if (errors.length < IMPACT_MAX_ERRORS && !seen.has(it.error)) {
        seen.add(it.error);
        errors.push({ rowId: it.rowId, index: it.index, message: it.error });
      }
      continue;
    }
    if (sameValue(it.before, it.after)) continue;
    changed++;
    if (opts.numeric) {
      const b = asDec(it.before);
      const a = asDec(it.after);
      const delta = a && b ? a.sub(b) : null;
      if (delta) total = total.add(delta);
      changes.push({ rowId: it.rowId, index: it.index, before: it.before ?? null, after: it.after ?? null, delta: delta ? delta.toNumber() : null });
    } else {
      const key = JSON.stringify([it.before ?? null, it.after ?? null]);
      const m = moves.get(key);
      if (m) m.count++;
      else if (moves.size < IMPACT_MAX_MOVES) moves.set(key, { from: it.before ?? null, to: it.after ?? null, count: 1 });
    }
  }
  const evaluated = items.length;
  const largest = changes
    .map((c, i) => ({ c, i }))
    .sort((x, y) => {
      const ax = x.c.delta === null ? -1 : Math.abs(x.c.delta);
      const ay = y.c.delta === null ? -1 : Math.abs(y.c.delta);
      return ay - ax || x.i - y.i;
    })
    .slice(0, IMPACT_LARGEST)
    .map((x) => x.c);
  return {
    sampled: opts.sampled,
    rowsEvaluated: evaluated,
    rowsChanged: changed,
    outputType: opts.outputType,
    totalChange: opts.numeric ? total.toNumber() : null,
    largest: opts.numeric ? largest : [],
    errors,
    moves: opts.numeric ? null : [...moves.values()].sort((a, b) => b.count - a.count),
  };
}
