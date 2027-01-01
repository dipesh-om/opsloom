// Links from a run to the ops app. Built from the frozen helpers (`opsRowLink`, `opsRunLink`) and `opsUrl`, and only
// from values that are ids or slugs: a value that is not is never put in a URL.
import { isUuid, opsRowLink, opsRunLink, type RunSummaryDTO } from "@wb/types";
import { opsUrl } from "@wb/core/urls";

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A workspace segment as the ops app takes it: the id, or a slug. */
const isWorkspaceSegment = (ws: string): boolean => isUuid(ws) || SEGMENT_RE.test(ws);

/** The bound row of a run in the ops app, or null for a standalone run or ids that are not ids. */
export function opsRecordUrl(ws: string, run: Pick<RunSummaryDTO, "tableId" | "rowId">): string | null {
  if (!isWorkspaceSegment(ws) || !isUuid(run.tableId) || !isUuid(run.rowId)) return null;
  return opsUrl(opsRowLink(ws, run.tableId, run.rowId));
}

export function opsRunUrl(ws: string, runId: string): string | null {
  if (!isWorkspaceSegment(ws) || !isUuid(runId)) return null;
  return opsUrl(opsRunLink(ws, runId));
}
