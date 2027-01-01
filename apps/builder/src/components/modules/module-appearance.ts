import { NAV_ICON_NAMES } from "@wb/core/shell/icon-names";

/** The four category colours the picker offers (the same ones a module gets by position when it has none). */
export const MODULE_COLOURS = ["var(--category-1)", "var(--category-2)", "var(--category-3)", "var(--category-4)"] as const;

type Appearance = { icon: string | null; color: string | null };

/** The allow-listed icon names, sorted, (NAV_ICON_NAMES in @wb/core). */
export function moduleIconChoices(): string[] {
  return [...NAV_ICON_NAMES].sort();
}

/** What to send: only the fields the person changed, so a stored emoji or custom colour they did not touch survives a save. */
export function appearancePatch(before: Appearance, after: Appearance): { icon?: string | null; color?: string | null } {
  const patch: { icon?: string | null; color?: string | null } = {};
  if (after.icon !== before.icon) patch.icon = after.icon;
  if (after.color !== before.color) patch.color = after.color;
  return patch;
}

/** Whether a stored value is one the picker offers. */
export function isOfferedIcon(icon: string | null): boolean {
  return icon !== null && (NAV_ICON_NAMES as readonly string[]).includes(icon);
}

export function isOfferedColour(color: string | null): boolean {
  return color !== null && (MODULE_COLOURS as readonly string[]).includes(color);
}

/** An icon id as words ("bar-chart" -> "Bar chart"): the radio's accessible name. */
export function iconLabel(name: string): string {
  const words = name.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
