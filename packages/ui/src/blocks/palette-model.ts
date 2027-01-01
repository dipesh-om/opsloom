/** The colour choice: Graphite (the default) or Violet. No React and no DOM at import time, so the logic is testable on its own. */
export const PALETTES = ["graphite", "violet"] as const;
export type Palette = (typeof PALETTES)[number];
export const PALETTE_STORAGE_KEY = "wb-palette";

/** A stored or attribute value to a palette: only the exact string "violet" selects Violet; anything else is Graphite. */
export function parsePalette(raw: string | null | undefined): Palette {
  return raw === "violet" ? "violet" : "graphite";
}

export function otherPalette(p: Palette): Palette {
  return p === "violet" ? "graphite" : "violet";
}

/**
 * Runs before first paint (like the dark-mode script), so a Violet user never sees a flash of Graphite. Plain ES5, no imports.
 * It sets the attribute only for a stored "violet", never writes the stored value into the page, and does nothing when storage is blocked.
 */
export const PALETTE_INIT_SCRIPT = `try{if(localStorage.getItem(${JSON.stringify(PALETTE_STORAGE_KEY)})==="violet")document.documentElement.dataset.palette="violet"}catch(e){}`;

/**
 * The client-side twin of PALETTE_INIT_SCRIPT, for a page the server sent WITHOUT it (in development Next answers a not-found with its bare
 * error shell, which has no root layout). Sets Violet from storage; never removes a palette already set, and does nothing when storage is blocked.
 * Any throw from `storage.getItem` is caught here. A caller that gets `window.localStorage` into a variable first must guard that read itself:
 * the property getter throws when storage is denied (theme-provider.tsx passes a lambda that reads it lazily, inside this try).
 */
export function applySavedPalette(storage: { getItem(key: string): string | null }, dataset: Record<string, string | undefined>): void {
  try {
    if (parsePalette(storage.getItem(PALETTE_STORAGE_KEY)) === "violet") dataset.palette = "violet";
  } catch {
    // storage blocked: Graphite
  }
}
