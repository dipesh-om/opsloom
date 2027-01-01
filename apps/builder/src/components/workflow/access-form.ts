/** The escalation field: empty = none, otherwise a whole number of hours, at least 1. */
export function parseHours(text: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const t = text.trim();
  if (t === "") return { ok: true, value: null };
  if (/^[1-9]\d*$/.test(t)) return { ok: true, value: Number(t) };
  return { ok: false, error: "Enter a whole number of hours, at least 1" };
}
