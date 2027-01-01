// Whether the checklist holds changes that are not saved, decided from data alone (no React).
import type { PhotoChecklistValue } from "@wb/types";

/** JSON with object keys sorted, so a value that came back from the database with its keys reordered still compares equal. Array order is kept. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export const sameChecklist = (a: PhotoChecklistValue | null | undefined, b: PhotoChecklistValue | null | undefined): boolean => canonical(a ?? null) === canonical(b ?? null);

/** `host` = the host's own answer (the record page's save cycle), which wins; without it the draft is compared with the baseline. */
export const checklistDirty = (value: PhotoChecklistValue | null | undefined, baseline: PhotoChecklistValue | null | undefined, host?: boolean): boolean => host ?? !sameChecklist(value, baseline);
