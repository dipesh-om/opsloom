import type { ThemeEnv } from "./theme-controller";

const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * The real window and document for the controller; transitions are switched off for the frame the swap happens in.
 * `window.localStorage` is a getter that THROWS when storage is denied, so it is only ever touched inside these two
 * functions, which the controller calls inside try/catch. Never read it into a field here.
 */
export function browserEnv(win: Window, doc: Document): ThemeEnv {
  return {
    storage: {
      getItem: (k) => win.localStorage.getItem(k),
      setItem: (k, v) => win.localStorage.setItem(k, v),
    },
    root: doc.documentElement,
    systemDark: () => win.matchMedia(DARK_QUERY).matches,
    withoutTransitions(change) {
      const style = doc.createElement("style");
      style.appendChild(doc.createTextNode("*,*::before,*::after{transition:none!important}"));
      doc.head.appendChild(style);
      change();
      win.getComputedStyle(doc.body);
      setTimeout(() => style.remove(), 1);
    },
  };
}
