// The publish checklist (pure: imported by the Publish panel and `node --test`). It mirrors the server's order in
// `publish.ts` (four-eyes, definition, tests, effective date); the server stays the authority and its errors are shown too.
import type { Problem } from "@wb/types";

type ReadinessStatus = "ok" | "fail" | "todo";
export type ReadinessItem = { id: "draft" | "saved" | "problems" | "tests" | "effective_date" | "four_eyes"; label: string; status: ReadinessStatus; detail?: string };

export type ReadinessInput = {
  hasDraft: boolean;
  archived: boolean;
  /** The local edits are saved: the server tests, dry-runs and publishes the last saved draft, not the local one. */
  draftSaved: boolean;
  /** The caller may run tests (manage_rules); without it a not-yet-run test set is a hint, since the server re-runs it at publish. */
  canRunTests: boolean;
  problems: readonly Problem[] | null | undefined;
  testsCount: number;
  /** The newest server test run for the draft, or null when it has not been run. */
  testsRun: { passed: number; failed: number } | null;
  effectiveFrom: string;
  /** The earliest date a new version may take; null for the first version. */
  minEffectiveFrom: string | null;
  /** The workspace's four-eyes setting; null when it is not known (the server decides). */
  publisherMustDiffer: boolean | null;
  lastEditorId: string | null;
  currentUserId: string | null;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar date between 1900 and 2999 (the server's rule). */
export function isCalendarDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  if (y < 1900 || y > 2999) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** The earliest effective date of a new version: none for the first, else the later of today and the latest published date. */
export function minEffectiveFrom(versions: readonly { status: string; effectiveFrom: string | null }[] | null | undefined, today: string): string | null {
  const live = (Array.isArray(versions) ? versions : []).filter((v) => v && v.status === "published");
  if (live.length === 0) return null;
  const latest = live.reduce((m, v) => (typeof v.effectiveFrom === "string" && v.effectiveFrom > m ? v.effectiveFrom : m), "");
  return latest > today ? latest : today;
}

export function publishReadiness(i: ReadinessInput): { items: ReadinessItem[]; ready: boolean } {
  const items: ReadinessItem[] = [];
  items.push(
    !i.hasDraft
      ? { id: "draft", label: "A draft to publish", status: "fail", detail: "The rule has no draft." }
      : i.archived
        ? { id: "draft", label: "A draft to publish", status: "fail", detail: "An archived rule cannot be published." }
        : { id: "draft", label: "A draft to publish", status: "ok" },
  );
  items.push(i.draftSaved ? { id: "saved", label: "Draft saved", status: "ok" } : { id: "saved", label: "Draft saved", status: "todo", detail: "Wait for your edits to save." });
  const errors = (Array.isArray(i.problems) ? i.problems : []).filter((p) => p?.level === "error").length;
  items.push(errors > 0 ? { id: "problems", label: "No errors", status: "fail", detail: errors === 1 ? "1 error to fix." : `${errors} errors to fix.` } : { id: "problems", label: "No errors", status: "ok" });
  const count = Number.isFinite(i.testsCount) ? i.testsCount : 0;
  if (count <= 0) items.push({ id: "tests", label: "Tests pass", status: "fail", detail: "A rule needs at least one test to be published." });
  else if (!i.testsRun) {
    items.push(
      i.canRunTests
        ? { id: "tests", label: "Tests pass", status: "todo", detail: "Run the tests." }
        : { id: "tests", label: "Tests pass", status: "ok", detail: "Not run here; the server runs the tests when you publish." },
    );
  }
  else if (i.testsRun.failed > 0) items.push({ id: "tests", label: "Tests pass", status: "fail", detail: `${i.testsRun.failed} of ${i.testsRun.passed + i.testsRun.failed} tests fail.` });
  else items.push({ id: "tests", label: "Tests pass", status: "ok", detail: `${i.testsRun.passed} passed.` });
  if (!isCalendarDate(i.effectiveFrom)) items.push({ id: "effective_date", label: "Effective date", status: "fail", detail: "Pick a valid date." });
  else if (i.minEffectiveFrom !== null && i.effectiveFrom < i.minEffectiveFrom) items.push({ id: "effective_date", label: "Effective date", status: "fail", detail: `A new version cannot start before ${i.minEffectiveFrom}.` });
  else items.push({ id: "effective_date", label: "Effective date", status: "ok" });
  if (i.publisherMustDiffer === true && i.lastEditorId !== null && i.lastEditorId === i.currentUserId) {
    items.push({ id: "four_eyes", label: "Four-eyes", status: "fail", detail: "You made the last edit; another publisher must publish this draft." });
  } else {
    items.push({ id: "four_eyes", label: "Four-eyes", status: "ok", detail: i.publisherMustDiffer === null ? "Not checked here; the server enforces it." : undefined });
  }
  return { items, ready: items.every((x) => x.status === "ok") };
}
