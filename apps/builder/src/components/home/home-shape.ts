// What the last load of Home showed, remembered per workspace so the next load can reserve exactly that height (pure: imported by `node --test`).

/** How many rows Needs attention drew, whether First steps was drawn, and how many cards the template block drew (the templates and the New workflow card: how many rows that is depends on the width, so the cards are what is remembered). */
export type HomeShape = { attention: number; firstSteps: boolean; cards: number };

/** The most template cards reserved: a workspace with more shifts once. */
export const MAX_CARDS = 24;

/** The most draft rows Needs attention lists before "and N more". */
export const SHOWN_DRAFTS = 5;

/** The most rows Needs attention can draw: five drafts, the "more" row and the failed-runs row. */
export const MAX_ATTENTION_ROWS = SHOWN_DRAFTS + 2;

export const shapeCookieName = (seg: string) => `wb-home-shape-${encodeURIComponent(seg)}`;

/** Rows Needs attention draws: up to five drafts, a "more" row past five, and one row for failed runs. */
export function attentionRows(drafts: number, failedRuns: number): number {
  return Math.min(drafts, SHOWN_DRAFTS) + (drafts > SHOWN_DRAFTS ? 1 : 0) + (failedRuns > 0 ? 1 : 0);
}

export const formatShape = (s: HomeShape): string => `${s.attention}:${s.firstSteps ? 1 : 0}:${s.cards}`;

/** `null` when nothing valid is remembered (the first load of a workspace, or a cookie that is not `<number>:<0|1>` with an optional `:<number>`): nothing is reserved. Counts past the real maximum are clamped to it; an older cookie without the card count reserves the one card of a workspace with no templates. */
export function parseShape(raw: string | undefined | null): HomeShape | null {
  const m = /^(\d{1,6}):([01])(?::(\d{1,6}))?$/.exec(raw ?? "");
  return m ? { attention: Math.min(Number(m[1]), MAX_ATTENTION_ROWS), firstSteps: m[2] === "1", cards: Math.min(Math.max(Number(m[3] ?? 1), 1), MAX_CARDS) } : null;
}
