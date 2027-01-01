import type { WorkflowSummaryDTO } from "@wb/types";

export type WorkflowStatus = "published" | "draft" | "unpublished";
export type StatusFilter = "any" | WorkflowStatus;

/** A workflow can be published and have a newer draft at once; with neither it is "unpublished". */
export function workflowStatuses(
  w: Pick<WorkflowSummaryDTO, "publishedVersionId" | "draftVersionId">,
): WorkflowStatus[] {
  const out: WorkflowStatus[] = [];
  if (w.publishedVersionId) out.push("published");
  if (w.draftVersionId) out.push("draft");
  return out.length ? out : ["unpublished"];
}

/** Search over name, key and description (case-insensitive, trimmed), narrowed by status. Order is kept. */
export function filterWorkflows(
  rows: WorkflowSummaryDTO[],
  q: string,
  status: StatusFilter,
): WorkflowSummaryDTO[] {
  const needle = q.trim().toLowerCase();
  return rows.filter((r) => {
    if (status !== "any" && !workflowStatuses(r).includes(status)) return false;
    if (!needle) return true;
    return [r.name, r.key, r.description ?? ""].some((s) => s.toLowerCase().includes(needle));
  });
}

/** "3 workflows", "1 workflow", "2 of 9 workflows". */
export function countLabel(shown: number, total: number, singular: string, plural: string): string {
  if (shown !== total) return `${shown} of ${total} ${plural}`;
  return `${total} ${total === 1 ? singular : plural}`;
}

/**
 * The widest form a list's count can take for the same total: "2 reports" and "1 of 2 reports" become "2 of 2 reports" (a search turns
 * the first into the second as you type; the count box reserves this width so the bar does not shift). `null` when the text is not a count.
 */
export function widestCountLabel(count: string): string | null {
  const m = /^([\d,]+)(?: of ([\d,]+))? (\S.*)$/.exec(count);
  if (!m) return null;
  const total = m[2] ?? m[1]!;
  const noun = m[3]!;
  return `${total} of ${total} ${total === "1" && !noun.endsWith("s") ? `${noun}s` : noun}`;
}

/** The one status look of the builder's lists (rendered with StatusBadge): published success, draft warning, not published and archived neutral. */
export const STATUS_TONE = { published: "success", draft: "warning", unpublished: "neutral", archived: "neutral" } as const;
export const STATUS_LABEL = { published: "Published", draft: "Draft", unpublished: "Not published", archived: "Archived" } as const;

/** What a form or function's single status cell shows. */
export function versionStatus(x: { archivedAt?: string | null; publishedVersionId?: string | null }): "archived" | "published" | "unpublished" {
  if (x.archivedAt) return "archived";
  return x.publishedVersionId ? "published" : "unpublished";
}

/** A report's status tone: ready is good, broken or failed is bad, a draft is a draft (as for workflows, forms and rules), anything else (refreshing, never run) is neutral. */
export function reportStatusTone(status: string): "success" | "danger" | "warning" | "neutral" {
  if (status === "ready") return "success";
  if (status === "broken" || status === "failed") return "danger";
  if (status === "draft") return "warning";
  return "neutral";
}
