// The report designer's unsaved draft, kept in a module-level map above the designer's unmount so leaving the page
// and coming back (or a client navigation) does not lose edits. Pure: imported by the designer and `node --test`.
import { syncHeld } from "../workflow/held-drafts.ts";
import type { ReportDefinition } from "../../lib/reports-dto.ts";

/** A held draft remembers the saved definition it was edited from, so it is restored only onto that same version. */
export type HeldReport = { base: ReportDefinition; draft: ReportDefinition };

export const heldReports = new Map<string, HeldReport>();

// Key order is not a difference: the server stores jsonb, which reorders keys, so a refetched definition can match the one we saved.
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** The definition to open with: the held draft when the server still has the version it was edited from, else the server's. */
export function openingDefinition(held: HeldReport | undefined, server: ReportDefinition): ReportDefinition {
  return held && stable(held.base) === stable(server) ? held.draft : server;
}

/** Hold the draft while it differs from the saved definition, release it once saved. */
export function holdReport(id: string, saved: ReportDefinition, draft: ReportDefinition): void {
  syncHeld(heldReports, id, draft !== saved, { base: saved, draft });
}

/** The short text next to Save (the first problem is shown in the page body): what stands between the person and a stored report. */
export function saveStateText(s: { saving: boolean; dirty: boolean; problems: readonly { message: string }[] }): string {
  if (s.saving) return "Saving…";
  if (s.problems.length > 0) return `Not saved: ${s.problems.length} ${s.problems.length === 1 ? "problem" : "problems"}`;
  return s.dirty ? "Unsaved changes" : "Saved";
}

/** The pill's kind for the same state as `saveStateText`. */
export function saveKind(s: { saving: boolean; dirty: boolean; problems: readonly unknown[] }): "saved" | "saving" | "unsaved" | "error" {
  if (s.saving) return "saving";
  if (s.problems.length > 0) return "error";
  return s.dirty ? "unsaved" : "saved";
}
