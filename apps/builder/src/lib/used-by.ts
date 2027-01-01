import { asPlatformError } from "./errors.ts";

const KIND_LABEL: Record<string, string> = {
  binding: "workflow",
  inflow_sync: "Inflow sync",
  form: "form",
  access_scope: "access rule",
  calc: "calculation",
  row_check: "check",
};

/** The server refuses to delete a column that is still used; this names the users (`column_in_use`, `in_use_by_report`), or null for any other error. */
export function deleteRefusal(e: unknown): string | null {
  const err = asPlatformError(e);
  const d = err?.details as { usedBy?: { kind?: string; name?: string }[]; reports?: { name?: string }[] } | undefined;
  if (err?.code === "column_in_use" && d?.usedBy?.length) {
    return `Still used by: ${d.usedBy.map((u) => `${KIND_LABEL[u.kind ?? ""] ?? "item"} ${u.name}`).join(", ")}. Remove those first.`;
  }
  if (err?.code === "in_use_by_report" && d?.reports?.length) return `Still read by reports: ${d.reports.map((r) => r.name).join(", ")}. Change or delete them first.`;
  return null;
}

/** A module can only be deleted when it has no tables: say so before the user confirms. */
export function moduleDeleteWarning(tables: readonly { name: string }[]): string {
  if (tables.length === 0) return "This can't be undone.";
  const n = tables.length;
  return `It still has ${n} table${n === 1 ? "" : "s"} (${tables.map((t) => t.name).join(", ")}). Delete or move ${n === 1 ? "it" : "them"} first: a module can only be deleted when it is empty.`;
}
