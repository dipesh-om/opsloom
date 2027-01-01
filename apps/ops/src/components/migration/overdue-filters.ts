// URL filters of the "Overdue at migration" queue. Pure (imported by `node --test`).
export type OverdueFilters = { workflow?: string; table?: string; minAgeHours?: string };

const KEYS = ["workflow", "table", "minAgeHours"] as const;

/** The age choices: how long a run has been overdue at least. Values are the `minAgeHours` query value. */
export const OVERDUE_AGES: readonly { value: string; label: string }[] = [
  { value: "1", label: "At least 1 hour" },
  { value: "24", label: "At least 1 day" },
  { value: "72", label: "At least 3 days" },
];

export function parseOverdueFilters(sp: URLSearchParams): OverdueFilters {
  const out: OverdueFilters = {};
  for (const k of KEYS) {
    const v = sp.get(k);
    if (!v) continue;
    // a hand-edited age that is not a non-negative number is dropped (the server would answer 422)
    if (k === "minAgeHours" && !(Number.isFinite(Number(v)) && Number(v) >= 0)) continue;
    out[k] = v;
  }
  return out;
}

/** `base` keeps the params that are not filters. */
export function toOverdueSearchParams(filters: OverdueFilters, base: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(base);
  for (const k of KEYS) out.delete(k);
  for (const k of KEYS) {
    const v = filters[k];
    if (v) out.set(k, v);
  }
  return out;
}
