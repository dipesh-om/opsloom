import { PlatformHttpError } from "@wb/types";
import type { ActionView } from "./action-outcome.ts";
import { checklistFrom, type ChecklistItem } from "./checklist.ts";

// The "What will this do?" preview, as plain data (spec D5): it never changes the action view, so it can never end or
// start a press, and a late answer is dropped.

/** A refused preview is shown as lines in the preview; the view (and so `pending`) is returned untouched. */
export function previewOutcome(view: ActionView, error: unknown): { view: ActionView; items: ChecklistItem[] } {
  const items =
    error instanceof PlatformHttpError
      ? checklistFrom(error)
      : [{ stage: "access", label: "Access", showKey: false, status: "failed", message: error instanceof Error ? error.message : "The check failed" } satisfies ChecklistItem];
  return { view, items };
}

/** Which request may still answer: the newest one, and none once a press has started. */
export function latestOf() {
  let n = 0;
  return {
    next: () => ++n,
    invalidate: () => {
      n += 1;
    },
    isCurrent: (token: number) => token === n,
  };
}

/** One line per identical keyed step; a line with no key is never merged, and differing text or key keeps lines apart. */
export function dedupeItems(items: ChecklistItem[]): ChecklistItem[] {
  const seen = new Set<string>();
  return items.filter((it) => {
    if (!it.key) return true;
    const id = JSON.stringify([it.stage, it.label, it.key, it.status, it.message ?? ""]);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** The changed field to check again, when it currently shows an error (so the message goes as soon as the value is valid). */
export function fieldToRevalidate(name: string | undefined, showsError: boolean): string | null {
  return name && showsError ? name : null;
}
