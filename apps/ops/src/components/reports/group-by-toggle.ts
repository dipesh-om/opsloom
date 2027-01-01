/**
 * The groupings the user pushed that the URL-driven `value` prop has not shown yet (oldest first), and the prop they were
 * pushed on top of. Each is dropped as soon as the URL shows it; a URL that shows none of them drops the whole list.
 */
export interface PendingGroupBy {
  base: string;
  queue: string[][];
}

const same = (a: string[]) => a.join(",");

/** Drops what the URL has caught up with: through the entry it shows; everything when it shows neither the base nor an entry (Back, Reset view, a refused push). */
export function reconcileGroupBy(pending: PendingGroupBy | null, value: string[]): PendingGroupBy | null {
  if (!pending) return null;
  const shown = same(value);
  const last = pending.queue[pending.queue.length - 1];
  if (shown === pending.base && (!last || same(last) !== shown)) return pending; // not applied yet
  const at = pending.queue.map(same).lastIndexOf(shown);
  if (at === -1) return null;
  const rest = pending.queue.slice(at + 1);
  return rest.length === 0 ? null : { base: shown, queue: rest };
}

/** The grouping to build the next toggle on: the newest pending push, else the prop. */
export function currentGroupBy(pending: PendingGroupBy | null, value: string[]): string[] {
  const p = reconcileGroupBy(pending, value);
  return p ? p.queue[p.queue.length - 1]! : value;
}

/** Ticks or unticks `key` on the latest grouping (not a stale prop, so quick toggles do not lose each other), in the definition order. */
export function toggleGroupBy(order: string[], pending: PendingGroupBy | null, value: string[], key: string, on: boolean): PendingGroupBy {
  const p = reconcileGroupBy(pending, value);
  const current = p ? p.queue[p.queue.length - 1]! : value;
  const next = order.filter((k) => (k === key ? on : current.includes(k)));
  return { base: p ? p.base : same(value), queue: [...(p ? p.queue : []), next] };
}
