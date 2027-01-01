import { cappedCount } from "../home/home-model.ts";

/**
 * The shell first reads one page of `my-tasks` (limit 200), then asks `my-tasks/count` in the background (wb#1016). A count is a floor when
 * the page was full and the exact count has not arrived yet, or when the exact count stopped at its cap (1,000). A floor is shown with a "+"
 * (as Home's "Waiting on you" tile does) and read as "or more"; an exact count shows as is. Nothing is invented for a table with none.
 */

/** What the shell shows: the exact answer when the count arrived, else the first page's floor. */
export interface ShownCounts {
  total: number;
  byTable: Record<string, number>;
  /** true when `total` and every table count are floors ("or more") */
  floor: boolean;
}

/** Combines the first page of tasks with the count endpoint's answer (undefined until it arrives or when it failed). */
export function shownCounts(page: { total: number; byTable: Record<string, number>; hasMore: boolean }, exact: { total: number; byTable: Record<string, number>; capped: boolean } | undefined): ShownCounts {
  if (!exact) return { total: page.total, byTable: page.byTable, floor: page.hasMore };
  return { total: exact.total, byTable: exact.byTable, floor: exact.capped };
}

/** The sidebar's My tasks badge: "200+", "7", or nothing for 0. */
export function tasksBadge(total: number, hasMore: boolean): string | null {
  return total > 0 ? cappedCount(total, hasMore) : null;
}

/** A table's waiting count ("3+", "3"), or nothing when it has none in the page. */
export function tableCount(n: number, hasMore: boolean): string | null {
  return n > 0 ? cappedCount(n, hasMore) : null;
}

/** For aria labels: "200 or more", "1,000 or more", "3". */
export function waitingWords(n: number, hasMore: boolean): string {
  const text = n.toLocaleString("en-US");
  return hasMore ? `${text} or more` : text;
}

/** The phone bar's badge: the text drawn (the small circle keeps its "99+" cap unless more tasks exist) and the words read aloud. */
export function phoneBadge(total: number, hasMore: boolean): { text: string; words: string } | null {
  if (total <= 0) return null;
  return { text: hasMore ? cappedCount(total, true) : total > 99 ? "99+" : String(total), words: waitingWords(total, hasMore) };
}
