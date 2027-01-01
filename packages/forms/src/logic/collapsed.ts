import type { FormSection } from "@wb/types";

/** A section is drawn collapsible only while a form is being filled in the single layout, drawn whole (spec "How it renders"). */
export function isCollapsible(section: FormSection, ctx: { mode: "edit" | "read"; layout: "single" | "steps" | "tabs"; sectionIds?: readonly string[] }): boolean {
  return section.collapsed === true && ctx.mode === "edit" && ctx.layout === "single" && !ctx.sectionIds;
}

/** Closed at first, unless it holds a required visible field that is empty, or a field with an error. */
export function startsOpen(input: { requiredEmpty: number; errors: number }): boolean {
  return input.requiredEmpty > 0 || input.errors > 0;
}

/** Open now: an error always opens it; otherwise the person's own choice wins, then the first-render rule. */
export function sectionOpen(input: { chosen: boolean | undefined; requiredEmpty: number; errors: number }): boolean {
  return input.errors > 0 || (input.chosen ?? startsOpen(input));
}

/** A section an error opened is kept open: record it as chosen so it does not snap shut when the error clears. Returns the same object when nothing changes. */
export function chosenAfterErrors(chosen: Record<string, boolean>, erroredIds: readonly string[]): Record<string, boolean> {
  const missing = erroredIds.filter((id) => chosen[id] !== true);
  return missing.length === 0 ? chosen : { ...chosen, ...Object.fromEntries(missing.map((id) => [id, true])) };
}

/** The row's text: the title, or "More options", then the number of visible fields. */
export function collapsedLabel(section: FormSection, visibleFields: number): string {
  return `${section.title || "More options"} (${visibleFields})`;
}

/** True for undefined, null, "", an empty array and an object with no keys. `false` and `0` are values. */
export function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}
