// The record page's tab row below the `lg` breakpoint (OPS-C3): Details and the four conversation tabs in one row.
import { RECORD_TABS, type RecordTab } from "@wb/core/record/collab";

export const NARROW_TABS = ["details", ...RECORD_TABS] as const;
export type NarrowTab = (typeof NARROW_TABS)[number];

/** The tab a URL hash names (`#comments`, …); anything else, including no hash, is Details. */
export function narrowTabFromHash(hash: string): NarrowTab {
  const name = hash.startsWith("#") ? hash.slice(1) : hash;
  return RECORD_TABS.find((t) => t === name) ?? "details";
}

export const isConversationTab = (t: NarrowTab): t is RecordTab => t !== "details";
