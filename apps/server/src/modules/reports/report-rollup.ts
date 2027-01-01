import type { ResolvedDefinition } from './definition';

// Rollups (CE-L4): a group-by over the BUILT rows of a report. Pure SQL text over the view's columns, which the compiler
// built with the helper columns a re-aggregation needs (`<key>__s`/`__n` for avg, `<key>__c` for a share, `__n` rows).
// Everything stays numeric in SQL, so a total is exact; the reader returns it as text.

const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;

type Measure = ResolvedDefinition['measures'][number];

/** Whether a measure can be re-aggregated exactly from the built rows. `distinct` cannot (two groups may share a value). */
export const isRollupable = (m: Measure): boolean => m.fn !== 'distinct';

/**
 * The aggregate over the view's rows (alias `r`) that re-computes measure `m` for a coarser group, or null when it cannot
 * be (`distinct`, or a ratio of one). Exact: count/sum add, min/max keep, avg is Σsum/Σcount, a share is 100·Σmatching/Σrows.
 */
export function rollupExpr(def: ResolvedDefinition, m: Measure): string | null {
  switch (m.fn) {
    case 'count':
    case 'sum':
      return `coalesce(sum(r.${q(m.key)}), 0)`; // an empty total is 0, as the built sum is
    case 'min':
    case 'max':
      return `${m.fn}(r.${q(m.key)})`;
    case 'avg':
      return `sum(r.${q(`${m.key}__s`)}) / nullif(sum(r.${q(`${m.key}__n`)}), 0)`;
    case 'distinct':
      return null;
    case 'percent': {
      if (!('numerator' in m)) return `100 * sum(r.${q(`${m.key}__c`)})::numeric / nullif(sum(r.${q('__n')}), 0)`;
      const part = (key: string): string | null => {
        const p = def.measures.find((x) => x.key === key);
        return p ? rollupExpr(def, p) : null;
      };
      const num = part(m.numerator);
      const den = part(m.denominator);
      return num && den ? `100 * (${num})::numeric / nullif(${den}, 0)` : null;
    }
  }
}

/**
 * The select list and group-by list of a rollup over the view (alias `r`): the reader puts its compiled `where` between them.
 * A measure it cannot roll up is `null::numeric`. No group dimensions is one row (the total); `group` is then empty.
 */
export function rollupParts(def: ResolvedDefinition, groupBy: readonly string[]): { select: string; group: string } {
  const dims = groupBy.map((k) => `r.${q(k)} as ${q(k)}`);
  const measures = def.measures.map((m) => `${rollupExpr(def, m) ?? 'null::numeric'} as ${q(m.key)}`);
  return { select: [...dims, ...measures].join(', '), group: groupBy.map((k) => `r.${q(k)}`).join(', ') };
}
