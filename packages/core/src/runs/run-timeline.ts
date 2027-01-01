import type { RunHistoryEntryDTO } from "@wb/types";

// A run's history (RunDetailDTO.history) as timeline items: the stage (Start, a transition, a timer, …) and the results of
// its post-action steps.

export type TimelineResult = { label: string; status: "passed" | "failed" | "warned" | "skipped" | "queued"; message: string | undefined };

export type TimelineItem = {
  id: string;
  title: string;
  toState: string | null;
  actorKind: RunHistoryEntryDTO["actorKind"];
  actorId: string | null;
  note: string | null;
  createdAt: string;
  results: TimelineResult[];
};

/** `send_for_review` / `sendForReview` / `SEND.FOR.REVIEW` → `Send for review`. */
export function titleCase(key: string): string {
  const s = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  return s === "" ? "" : s.charAt(0).toUpperCase() + s.slice(1);
}

const KIND_TITLE: Record<Exclude<RunHistoryEntryDTO["kind"], "transition">, string> = {
  start: "Start",
  step: "Step",
  assignment: "Assignment",
  cancel: "Cancelled",
  timer: "Timer",
  signal: "Signal",
  migrated: "Imported",
  timers_restarted: "Timers restarted",
};

/** `transitionNames` (key → name) names a transition that is still offered; else its key in words. */
export function timelineItems(history: readonly RunHistoryEntryDTO[], transitionNames?: ReadonlyMap<string, string>): TimelineItem[] {
  return [...history]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((e) => ({
      id: e.id,
      title: e.kind === "transition" ? (e.transitionKey ? (transitionNames?.get(e.transitionKey) ?? titleCase(e.transitionKey)) : "Transition") : KIND_TITLE[e.kind],
      toState: e.toState?.name ?? null,
      actorKind: e.actorKind,
      actorId: e.actorId,
      note: e.note,
      createdAt: e.createdAt,
      results: (e.steps ?? [])
        .filter((s) => s.stage === "post_actions")
        .map((s) => ({ label: s.key ?? "Post actions", status: s.status, message: s.message })),
    }));
}
