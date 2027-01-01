import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createThemeController, type ThemeState } from "./theme-controller.ts";
import { THEME_STORAGE_KEY } from "./theme-model.ts";

describe("[builder-ui] light and dark controller", () => {
  function setup(opts: { saved?: string; classes?: string[]; systemDark?: boolean; blocked?: boolean } = {}) {
    const store = new Map<string, string>(opts.saved ? [[THEME_STORAGE_KEY, opts.saved]] : []);
    const classes = new Set<string>(opts.classes ?? []);
    const env = {
      storage: {
        getItem: (k: string) => { if (opts.blocked) throw new Error("blocked"); return store.get(k) ?? null; },
        setItem: (k: string, v: string) => { if (opts.blocked) throw new Error("blocked"); store.set(k, v); },
      },
      root: { classList: { add: (c: string) => void classes.add(c), remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)), contains: (c: string) => classes.has(c) }, style: { colorScheme: "" } },
      systemDark: () => sys.dark,
      withoutTransitions: (change: () => void) => { transitions += 1; change(); },
    };
    const sys = { dark: opts.systemDark ?? false };
    let transitions = 0;
    const seen: ThemeState[] = [];
    const c = createThemeController(env, (s) => seen.push(s));
    return { c, store, classes, env, sys, seen, last: () => seen[seen.length - 1], transitions: () => transitions };
  }

  test("mount takes the saved choice and resolves system to the OS setting", () => {
    const a = setup({ saved: "dark", classes: ["dark"] });
    a.c.mount();
    assert.deepEqual(a.last(), { theme: "dark", resolvedTheme: "dark" });
    const b = setup({ systemDark: true, classes: ["dark"] });
    b.c.mount();
    assert.deepEqual(b.last(), { theme: "system", resolvedTheme: "dark" });
  });

  test("mount leaves <html> alone when the init script already set the class, and sets it when it did not (the dev not-found page)", () => {
    const set = setup({ saved: "dark", classes: ["dark"] });
    set.c.mount();
    assert.equal(set.transitions(), 0);
    const unset = setup({ saved: "dark" });
    unset.c.mount();
    assert.deepEqual([...unset.classes], ["dark"]);
    assert.equal(unset.env.root.style.colorScheme, "dark");
  });

  test("set saves the choice under the old storage key, swaps the class and colour scheme, with transitions off", () => {
    const a = setup({ classes: ["light"] });
    a.c.mount();
    a.c.set("dark");
    assert.equal(a.store.get("theme"), "dark");
    assert.deepEqual([...a.classes], ["dark"]);
    assert.equal(a.env.root.style.colorScheme, "dark");
    assert.deepEqual(a.last(), { theme: "dark", resolvedTheme: "dark" });
    assert.equal(a.transitions(), 1);
  });

  test("set accepts a function of the current choice, also with storage blocked", () => {
    const a = setup({ blocked: true });
    a.c.mount();
    const flip = () => a.c.set((p) => (p === "dark" ? "light" : "dark"));
    flip();
    assert.equal(a.last()?.theme, "dark");
    flip();
    assert.equal(a.last()?.theme, "light");
    assert.deepEqual([...a.classes], ["light"]);
  });

  test("a storage event for the theme key takes the other tab's choice; other keys are ignored", () => {
    const a = setup({ classes: ["light"], saved: "light" });
    a.c.mount();
    a.store.set(THEME_STORAGE_KEY, "dark");
    a.c.storage("something-else");
    assert.deepEqual([...a.classes], ["light"]);
    a.c.storage(THEME_STORAGE_KEY);
    assert.deepEqual([...a.classes], ["dark"]);
    assert.equal(a.last()?.theme, "dark");
    a.store.set(THEME_STORAGE_KEY, "light");
    a.c.storage(null);
    assert.deepEqual([...a.classes], ["light"]);
  });

  test("an OS change moves a system choice and leaves a chosen one alone, also with storage blocked", () => {
    const sys = setup({ classes: ["light"] });
    sys.c.mount();
    sys.sys.dark = true;
    sys.c.system();
    assert.deepEqual([...sys.classes], ["dark"]);
    assert.deepEqual(sys.last(), { theme: "system", resolvedTheme: "dark" });

    const chosen = setup({ blocked: true });
    chosen.c.mount();
    chosen.c.set("light");
    chosen.sys.dark = true;
    const [changes, swaps] = [chosen.seen.length, chosen.transitions()];
    chosen.c.system();
    assert.equal(chosen.seen.length, changes, "no state change is published");
    assert.equal(chosen.transitions(), swaps, "<html> is not touched");
    assert.deepEqual([...chosen.classes], ["light"]);
    assert.equal(chosen.last()?.theme, "light");
  });
});
