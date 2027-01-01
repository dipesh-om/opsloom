// The last invalid JSON text of each JSON field, so switching operations does not lose it (`key|label`). Dropped with the
// draft it belongs to (held.ts `dropHeld`).
const invalidTexts = new Map<string, string>();

export const getInvalidText = (key: string, label: string): string | undefined => invalidTexts.get(`${key}|${label}`);

export function setInvalidText(key: string, label: string, text: string | null): void {
  if (text === null) invalidTexts.delete(`${key}|${label}`);
  else invalidTexts.set(`${key}|${label}`, text);
}

export function dropInvalidTexts(key: string): void {
  for (const k of [...invalidTexts.keys()]) if (k.startsWith(`${key}|`)) invalidTexts.delete(k);
}
