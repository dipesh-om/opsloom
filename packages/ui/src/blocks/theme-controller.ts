import { THEME_STORAGE_KEY } from "./theme-model.ts";

export type ThemeChoice = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";
export type ThemeState = { theme: ThemeChoice; resolvedTheme: ResolvedTheme };

/** What the controller touches, so tests can hand it fakes (the provider hands it the real window and document). */
export type ThemeEnv = {
  storage: Pick<Storage, "getItem" | "setItem">;
  root: { classList: { add(c: string): void; remove(...c: string[]): void; contains(c: string): boolean }; style: { colorScheme: string } };
  systemDark: () => boolean;
  /** Runs `change` with CSS transitions off for that frame. */
  withoutTransitions: (change: () => void) => void;
};

/**
 * The light/dark logic of ThemeProvider with no React and no global: the choice (`theme`), what it resolves to, persistence, the
 * `<html>` class, and the three things that change it (a call to `set`, another tab via `storage`, the OS setting via `system`).
 * `onChange` is told the new state every time it changes.
 */
export function createThemeController(env: ThemeEnv, onChange: (s: ThemeState) => void) {
  // The latest choice, kept here and not re-read from storage: with storage blocked the choice only lives in this page.
  let choice: ThemeChoice = "system";

  const read = (): ThemeChoice => {
    try {
      const v = env.storage.getItem(THEME_STORAGE_KEY);
      return v === "light" || v === "dark" || v === "system" ? v : "system";
    } catch {
      return "system";
    }
  };
  const resolve = (c: ThemeChoice): ResolvedTheme => (c === "system" ? (env.systemDark() ? "dark" : "light") : c);
  const apply = (resolved: ResolvedTheme) =>
    env.withoutTransitions(() => {
      env.root.classList.remove("light", "dark");
      env.root.classList.add(resolved);
      env.root.style.colorScheme = resolved;
    });
  const publish = (): ResolvedTheme => {
    const resolved = resolve(choice);
    onChange({ theme: choice, resolvedTheme: resolved });
    return resolved;
  };

  return {
    /** After the first render: take the saved choice. The init script has normally set the class already; where it has not (the dev not-found page), set it. */
    mount() {
      choice = read();
      const resolved = publish();
      if (!env.root.classList.contains(resolved)) apply(resolved);
    },
    /** A person picks a choice (or a function of the current one). */
    set(next: ThemeChoice | ((prev: ThemeChoice) => ThemeChoice)) {
      choice = typeof next === "function" ? next(choice) : next;
      try {
        env.storage.setItem(THEME_STORAGE_KEY, choice);
      } catch {
        // storage blocked: the choice lasts for this page only
      }
      apply(publish());
    },
    /** The `storage` event: another tab changed the choice. */
    storage(key: string | null) {
      if (key !== null && key !== THEME_STORAGE_KEY) return;
      choice = read();
      apply(publish());
    },
    /** The OS light/dark setting changed: only a "system" choice follows it. */
    system() {
      if (choice !== "system") return;
      apply(publish());
    },
  };
}
