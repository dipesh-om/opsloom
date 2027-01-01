/** A module's colour: its own when set, else one of the four category colours by its position in the list (a negative or fractional index counts as 0). */
export function moduleColor(color: string | null | undefined, index: number): string {
  if (color) return color;
  const i = Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0;
  return `var(--category-${(i % 4) + 1})`;
}

/** Modules in sidebar order (by `position`), as a new array: a module's index in it picks its default colour, in the sidebar and in the palette alike. */
export function modulesByPosition<T extends { position: number }>(modules: readonly T[]): T[] {
  return [...modules].sort((a, b) => a.position - b.position);
}
