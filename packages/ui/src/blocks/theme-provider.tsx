"use client";

import * as React from "react";
import { createThemeController, type ThemeChoice, type ThemeState } from "./theme-controller";
import { applySavedPalette } from "./palette-model";
import { browserEnv } from "./theme-env";

type ThemeContextValue = ThemeState & { setTheme: (t: ThemeChoice | ((prev: ThemeChoice) => ThemeChoice)) => void };

const DARK_QUERY = "(prefers-color-scheme: dark)";
const ThemeContext = React.createContext<ThemeContextValue | null>(null);

/**
 * Class-based light/dark theming (matches `.dark` in @wb/ui/styles/globals.css), same storage key and API as next-themes had; the logic is
 * in theme-controller.ts. It renders NO script: the before-first-paint one is `InitScripts` (blocks/init-scripts). next-themes made its
 * script from this client component, and on a not-found response in dev React logs "Encountered a script tag while rendering React component" for that.
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // The server (and the first client render) cannot know the choice: "system" resolved to light. The script has already set the real class on <html>, so nothing repaints.
  const [state, setState] = React.useState<ThemeState>({ theme: "system", resolvedTheme: "light" });
  const controller = React.useRef<ReturnType<typeof createThemeController> | null>(null);

  React.useEffect(() => {
    const c = createThemeController(browserEnv(window, document), setState);
    controller.current = c;
    const mq = window.matchMedia(DARK_QUERY);
    const onSystem = () => c.system();
    const onStorage = (e: StorageEvent) => c.storage(e.key);
    c.mount();
    // A page the server sent without the init script (dev not-found shell) still gets the saved Violet. `window.localStorage` itself can throw.
    applySavedPalette({ getItem: (k) => window.localStorage.getItem(k) }, document.documentElement.dataset);
    mq.addEventListener("change", onSystem);
    window.addEventListener("storage", onStorage);
    return () => {
      mq.removeEventListener("change", onSystem);
      window.removeEventListener("storage", onStorage);
      controller.current = null;
    };
  }, []);

  const setTheme = React.useCallback((t: ThemeChoice | ((prev: ThemeChoice) => ThemeChoice)) => controller.current?.set(t), []);
  const value = React.useMemo(() => ({ ...state, setTheme }), [state, setTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/** The theme choice (`light` | `dark` | `system`), what it resolves to, and a setter. Outside a ThemeProvider: system/light and a no-op setter (as next-themes). */
export function useTheme(): ThemeContextValue {
  return React.useContext(ThemeContext) ?? { theme: "system", resolvedTheme: "light", setTheme: () => {} };
}
