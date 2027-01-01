// Key suggestion for the create dialogs (module, table, column, workflow): a label becomes a snake_case key that
// always matches the column key pattern `^[a-z][a-z0-9_]{0,62}$` (the strictest of the key patterns).
const MAX_KEY_LENGTH = 63;

/** `'Café / Vendor #1'` → `'cafe_vendor_1'`; a leading non-letter gets `k_`; nothing usable gives `k_1`. */
export function suggestKey(label: string): string {
  const base = label
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) return "k_1";
  const key = /^[a-z]/.test(base) ? base : `k_${base}`;
  return key.slice(0, MAX_KEY_LENGTH).replace(/_+$/, "");
}
