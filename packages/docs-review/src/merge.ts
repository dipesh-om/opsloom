import type { ReviewExport, ReviewRecord } from './types.ts';

const time = (r: ReviewRecord): number => {
  const t = Date.parse(r.at);
  return Number.isNaN(t) ? 0 : t;
};

/** The newest review of each item across the exports (a later export wins a tie). `changedSince` lists the items whose newest
 *  review was written against a different content hash than the item has now, so a reader knows the review is stale. */
export function mergeReviews(exports: ReviewExport[], current: Record<string, string>): { reviews: ReviewRecord[]; changedSince: string[] } {
  const newest = new Map<string, ReviewRecord>();
  for (const e of exports) {
    for (const r of e.reviews) {
      const have = newest.get(r.id);
      if (!have || time(r) >= time(have)) newest.set(r.id, r);
    }
  }
  const reviews = [...newest.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const changedSince = reviews.filter((r) => Object.hasOwn(current, r.id) && current[r.id] !== r.hash).map((r) => r.id);
  return { reviews, changedSince };
}
