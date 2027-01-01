// The comparison report as the page needs it. Mirrors the server's `readyToSign` (rule-compare.service.ts): sign-off is
// allowed only on a `ready` report that lists every difference, each with a non-blank note. Every read is defensive:
// a report is data from the network.
import type { CompareReportDTO } from "@wb/types";
import { isRecord } from "@wb/types";

export type ReportLike = Pick<CompareReportDTO, "status" | "counts" | "differences">;
export type DiffRow = { rowId: string; stored: unknown; computed: unknown; difference: number | null; suggestedCause: string | null; note: string | null; hasNote: boolean };

export const NOTE_MAX = 2000;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const hasText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** The well-formed differences of a report, in order; anything else is skipped. */
export function diffRows(r: Pick<ReportLike, "differences"> | null | undefined): DiffRow[] {
  const list = isRecord(r) && Array.isArray(r.differences) ? r.differences : [];
  const out: DiffRow[] = [];
  for (const d of list) {
    if (!isRecord(d) || typeof d.rowId !== "string" || d.rowId === "") continue;
    out.push({
      rowId: d.rowId,
      stored: d.stored,
      computed: d.computed,
      difference: typeof d.difference === "number" && Number.isFinite(d.difference) ? d.difference : null,
      suggestedCause: typeof d.suggestedCause === "string" ? d.suggestedCause : null,
      note: typeof d.note === "string" ? d.note : null,
      hasNote: hasText(d.note),
    });
  }
  return out;
}

export function summaryOf(r: ReportLike | null | undefined) {
  const c: Record<string, unknown> = isRecord(r) && isRecord(r.counts) ? r.counts : {};
  const rows = diffRows(r);
  const different = num(c.different);
  const errors = num(c.errors);
  const listed = rows.length;
  return { rows: num(c.rows), equal: num(c.equal), different, errors, listed, noted: rows.filter((d) => d.hasNote).length, truncated: different + errors > listed };
}

export const isBuilding = (r: { status?: unknown } | null | undefined): boolean => isRecord(r) && r.status === "building";

/** Why sign-off is blocked, or null when it is allowed. */
export function signOffBlock(r: ReportLike | null | undefined): string | null {
  if (!isRecord(r)) return "No report.";
  if (r.status === "building") return "The report is still building.";
  if (r.status === "signed_off") return "The report is already signed off.";
  if (r.status !== "ready") return "Only a finished report can be signed off.";
  if (!isRecord(r.counts) || typeof r.counts.different !== "number" || typeof r.counts.errors !== "number" || !Array.isArray(r.differences)) return "The report is malformed.";
  const s = summaryOf(r);
  if (s.truncated) return "Not all differences are listed, so they cannot all be noted.";
  const open = s.listed - s.noted;
  if (open > 0) return `${open} ${open === 1 ? "difference" : "differences"} without a note.`;
  return null;
}

export const canSignOff = (r: ReportLike | null | undefined): boolean => signOffBlock(r) === null;

const STATUS: Record<string, string> = { building: "Building", ready: "Ready for review", failed: "Failed", signed_off: "Signed off" };
export const statusLabel = (status: unknown): string => (typeof status === "string" && STATUS[status]) || "Unknown";

export const noteDraftValid = (text: string): boolean => text.trim().length >= 1 && text.trim().length <= NOTE_MAX;

/** The saved note of one row in a note response, or undefined when the response does not list the row. */
function noteInReport(r: unknown, rowId: string): string | null | undefined {
  const list = isRecord(r) && Array.isArray(r.differences) ? r.differences : [];
  for (const d of list) if (isRecord(d) && d.rowId === rowId) return typeof d.note === "string" ? d.note : null;
  return undefined;
}

/**
 * Apply a note response to the cached report: only that row's note is taken from the response, so two quick saves on
 * different rows cannot overwrite each other with a stale copy of the other row. With nothing cached, the response is used.
 */
export function mergeNoteResponse<T extends ReportLike>(cached: T | undefined, response: T, rowId: string): T {
  if (!isRecord(cached) || !Array.isArray(cached.differences)) return response;
  const note = noteInReport(response, rowId);
  if (note === undefined) return cached;
  return { ...cached, differences: cached.differences.map((d) => (isRecord(d) && d.rowId === rowId ? { ...d, note } : d)) } as T;
}

/** Local note edits by row id; a row without an entry shows its saved note. */
export type NoteDrafts = Record<string, string>;

/** What a row's textarea shows: the local edit while editable, otherwise the saved note. */
export function shownNote(row: Pick<DiffRow, "rowId" | "note">, drafts: NoteDrafts, editable: boolean): string {
  const saved = row.note ?? "";
  if (!editable) return saved;
  return Object.hasOwn(drafts, row.rowId) ? drafts[row.rowId]! : saved;
}

/** Whether a row has a local edit that differs from its saved note (only while editable). */
export function isNoteDirty(row: Pick<DiffRow, "rowId" | "note">, drafts: NoteDrafts, editable: boolean): boolean {
  return editable && Object.hasOwn(drafts, row.rowId) && drafts[row.rowId]!.trim() !== (row.note ?? "").trim();
}

export const dirtyCount = (rows: readonly DiffRow[], drafts: NoteDrafts, editable: boolean): number => rows.filter((r) => isNoteDirty(r, drafts, editable)).length;

/** The sign-off hint: why it is blocked, plus a warning about unsaved notes; null when there is nothing to say. */
export function signOffHint(block: string | null, dirty: number): string | null {
  const warn = dirty > 0 ? `${dirty} ${dirty === 1 ? "note is" : "notes are"} unsaved; save ${dirty === 1 ? "it" : "them"} before signing off.` : null;
  if (block && warn) return `${block} ${warn}`;
  return block ?? warn;
}

/** A 409 on sign-off, by the server's `details.reason`; null when the error is not one we have copy for. */
export function signOffConflictText(code: unknown, details: unknown): string | null {
  if (code !== "conflict") return null;
  const reason = isRecord(details) ? details.reason : undefined;
  if (reason === "stale") return "A newer rule version was published or the column's rule changed; start a new comparison.";
  if (reason === "invalid_state") return "This report cannot be signed off in its current state; reload it.";
  return null;
}

export type PickerMode = "select" | "manual";

/**
 * Select the calculated column from a list, or type its key. The server does not yet send `calc` on columns, so when a
 * table's columns have loaded and none is calculated the list would always be empty: fall back to typing the key.
 */
export function calcPickerMode(tableId: string, columnsLoaded: boolean, calcCount: number): PickerMode {
  return tableId && columnsLoaded && calcCount === 0 ? "manual" : "select";
}

export const MANUAL_COLUMN_HINT = "Calculated columns could not be listed; enter the column key";
