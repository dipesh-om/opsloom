// Shared stress fixtures for stories (DESIGN.md §4.8 and the §5 PR checklist): an 80-character unbroken value, a
// 140% pseudo-locale label, and generators for "12 toolbar items" / "30 columns". Plain TS so node --test can import it.

/** 80 characters, no whitespace and no break opportunity: the value that breaks every `truncate`-less layout. */
export const LONG_UNBROKEN = "WB-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ-abcdefghijklmnopqrstuvwxyz-0123456789-END".slice(0, 80);

const ACCENT: Record<string, string> = {
  a: "á", e: "é", i: "í", o: "ó", u: "ú", c: "ç", n: "ñ", y: "ý", s: "š", z: "ž",
  A: "Á", E: "É", I: "Í", O: "Ó", U: "Ú", C: "Ç", N: "Ñ", Y: "Ý", S: "Š", Z: "Ž",
};
const FILLER = "lörém ïpsüm dölör sït ämét ";

/** Accents every letter it can and pads with filler so the result is at least 140% (we aim at 150%) of the input length. */
export function pseudoLocale(text: string): string {
  const accented = Array.from(text, (ch) => ACCENT[ch] ?? ch).join("");
  const target = Math.ceil(text.length * 1.5);
  if (accented.length >= target) return accented;
  const pad = FILLER.repeat(Math.ceil((target - accented.length) / FILLER.length)).slice(0, target - accented.length - 1);
  return `${accented} ${pad}`.trimEnd().padEnd(target, "ö");
}

export const STRESS_LABEL_BASE = "Assign to another team member";
export const PSEUDO_LABEL = pseudoLocale(STRESS_LABEL_BASE);

/** `n` toolbar-style items: id + label, the first with a pseudo-locale label. */
export function stressItems(n = 12): { id: string; label: string }[] {
  return Array.from({ length: n }, (_, i) => ({ id: `item-${i + 1}`, label: i === 0 ? PSEUDO_LABEL : `Action ${i + 1}` }));
}

/** `n` grid column ids/headers; every fifth header is a pseudo-locale label. */
export function stressColumns(n = 30): { id: string; header: string }[] {
  return Array.from({ length: n }, (_, i) => ({ id: `col-${i + 1}`, header: i % 5 === 4 ? pseudoLocale(`Column ${i + 1}`) : `Column ${i + 1}` }));
}
