/** localStorage key of the light/dark choice. Unchanged from next-themes' default, so a saved choice survives. */
export const THEME_STORAGE_KEY = "theme";

/**
 * Runs before first paint: puts `light` or `dark` on `<html>` (class and `color-scheme`) from the saved choice, or the system setting when there
 * is none, it is "system", it is not "light" or "dark" (a stray stored value never becomes a class), or storage is blocked (the read has its
 * own try/catch, so the system setting still applies). Plain ES5, no imports; an IIFE, so no variable is left on the page (t, d, e).
 */
export const THEME_INIT_SCRIPT = `(function(){try{var t;try{t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)})}catch(x){}var d=t==="light"||t==="dark"?t:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";var e=document.documentElement;e.classList.remove("light","dark");e.classList.add(d);e.style.colorScheme=d}catch(e){}})()`;
