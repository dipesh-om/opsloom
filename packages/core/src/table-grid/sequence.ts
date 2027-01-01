// Sequence guard: stamps each request with a ticket so a slow, older response (a realtime refetch racing a
// filter change) is discarded instead of overwriting newer data. Only the most recently issued ticket is current.

export type SequenceGuard = {
  /** Issue a new ticket; every earlier ticket stops being the latest. */
  next(): number;
  /** Whether `n` is the most recently issued ticket. */
  isLatest(n: number): boolean;
  /** The most recently issued ticket (0 before the first `next()`). */
  latest(): number;
};

export function createSequenceGuard(): SequenceGuard {
  let current = 0;
  return {
    next: () => ++current,
    isLatest: (n) => current > 0 && n === current,
    latest: () => current,
  };
}
