/** The value a text filter should apply for the typed text, or null when it trims to what is already applied. */
export function filterToApply(text: string, applied: string): string | null {
  const v = text.trim();
  return v === applied ? null : v;
}
