/**
 * `@RateLimit` buckets of the expensive reads (per workspace; the export is per caller) (N Task 9; the global `api` bucket of 600/min applies
 * on top). Sized for people, not for scripts: a grid page issues one `list` per scroll and a facet per open filter
 * popover, while an export streams the whole table and a global search scans every viewable table.
 */
export const QUERY_RATE_LIMITS = {
  /** Whole-table CSV streams: a burst of 10, one more every 6 s, for each caller (user id, or the workflow / sync / service identity). */
  export: { capacity: 10, refillPerMinute: 10, perCaller: true },
  /** Workspace-wide search (typing with a debounce): a burst of 60, then 2 per second. */
  search: { capacity: 60, refillPerMinute: 120 },
  /** Facet value lists (one per filter popover opened): a burst of 200, then 5 per second. */
  facets: { capacity: 200, refillPerMinute: 300 },
} as const;
