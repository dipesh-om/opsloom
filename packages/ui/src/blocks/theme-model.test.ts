import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";
import { THEME_INIT_SCRIPT, THEME_STORAGE_KEY } from "./theme-model.ts";

describe("[builder-ui] light and dark choice", () => {
  /** Runs the inline script against a fake document, storage and media query, returning what it leaves on <html>. */
  function run(stored: string | null, systemDark: boolean, throws = false) {
    const classes = new Set<string>(["light", "dark", "stale"]);
    const root = {
      classList: { add: (c: string) => classes.add(c), remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)) },
      style: { colorScheme: "" },
    };
    const localStorage = { getItem: (k: string) => { if (throws) throw new Error("blocked"); return k === THEME_STORAGE_KEY ? stored : null; } };
    vm.runInNewContext(THEME_INIT_SCRIPT, { document: { documentElement: root }, localStorage, matchMedia: () => ({ matches: systemDark }) });
    return { classes: [...classes].sort(), colorScheme: root.style.colorScheme };
  }

  test("the storage key is the one next-themes used, so a saved choice survives", () => {
    assert.equal(THEME_STORAGE_KEY, "theme");
  });

  test("the init script applies a saved dark or light choice", () => {
    assert.deepEqual(run("dark", false), { classes: ["dark", "stale"], colorScheme: "dark" });
    assert.deepEqual(run("light", true), { classes: ["light", "stale"], colorScheme: "light" });
  });

  test("the init script follows the system setting when nothing is saved or the choice is system", () => {
    assert.equal(run(null, true).colorScheme, "dark");
    assert.equal(run("system", false).colorScheme, "light");
  });

  test("the init script does not throw when storage is blocked, and follows the system setting", () => {
    assert.deepEqual(run(null, true, true), { classes: ["dark", "stale"], colorScheme: "dark" });
    assert.deepEqual(run(null, false, true), { classes: ["light", "stale"], colorScheme: "light" });
  });
});
