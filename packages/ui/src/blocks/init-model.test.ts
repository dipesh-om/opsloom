import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";
import { INIT_SCRIPT } from "./init-model.ts";
import { PALETTE_INIT_SCRIPT, PALETTE_STORAGE_KEY } from "./palette-model.ts";
import { THEME_INIT_SCRIPT, THEME_STORAGE_KEY } from "./theme-model.ts";

describe("[builder-ui] one first-paint script for dark mode and colour", () => {
  /** Runs the single script against a fake <html> and storage; `denied` makes every storage read throw, as blocked storage does. */
  function run(stored: Record<string, string>, opts: { systemDark?: boolean; denied?: boolean; deniedKey?: string } = {}) {
    const classes = new Set<string>();
    const dataset: Record<string, string> = {};
    const style: Record<string, string> = {};
    const root = {
      dataset,
      style,
      classList: { remove: (...c: string[]) => c.forEach((x) => classes.delete(x)), add: (...c: string[]) => c.forEach((x) => classes.add(x)) },
    };
    const localStorage = { getItem: (k: string) => { if (opts.denied || k === opts.deniedKey) throw new Error("blocked"); return stored[k] ?? null; } };
    const sandbox: Record<string, unknown> = { document: { documentElement: root }, localStorage, matchMedia: () => ({ matches: !!opts.systemDark }) };
    const before = Object.keys(sandbox);
    vm.runInNewContext(INIT_SCRIPT, sandbox);
    return { globals: Object.keys(sandbox).filter((k) => !before.includes(k)), classes: [...classes], palette: dataset.palette, colorScheme: style.colorScheme };
  }

  test("a saved dark choice and a saved violet choice are both applied by the one script", () => {
    const r = run({ [THEME_STORAGE_KEY]: "dark", [PALETTE_STORAGE_KEY]: "violet" });
    assert.deepEqual(r.classes, ["dark"]);
    assert.equal(r.palette, "violet");
    assert.equal(r.colorScheme, "dark");
  });

  test("with nothing saved it follows the OS scheme and leaves the palette graphite", () => {
    const r = run({}, { systemDark: true });
    assert.deepEqual(r.classes, ["dark"]);
    assert.equal(r.palette, undefined);
  });

  test("with storage denied it does not throw and still follows the OS scheme", () => {
    for (const systemDark of [true, false]) {
      const r = run({}, { systemDark, denied: true });
      assert.deepEqual(r.classes, [systemDark ? "dark" : "light"]);
      assert.equal(r.colorScheme, systemDark ? "dark" : "light");
      assert.equal(r.palette, undefined);
    }
  });

  test("a saved value that is not light, dark or system is ignored: the OS scheme applies and no stray class is added", () => {
    for (const bad of ["<x>", "Dark", "dark light", "violet"]) {
      const r = run({ [THEME_STORAGE_KEY]: bad }, { systemDark: true });
      assert.deepEqual(r.classes, ["dark"], bad);
      assert.equal(r.colorScheme, "dark", bad);
    }
  });

  test("what a corrupt saved value turns into as a string (undefined, [object Object], system) is ignored too", () => {
    for (const bad of ["undefined", "[object Object]", "null", "system", ""]) {
      const r = run({ [THEME_STORAGE_KEY]: bad }, { systemDark: true });
      assert.deepEqual(r.classes, ["dark"], bad);
    }
  });

  test("the script leaves no variable behind on the page (no stray t, d, e globals)", () => {
    const stores: Record<string, string>[] = [{ [THEME_STORAGE_KEY]: "dark", [PALETTE_STORAGE_KEY]: "violet" }, {}];
    for (const stored of stores) assert.deepEqual(run(stored).globals, []);
    assert.deepEqual(run({}, { denied: true }).globals, []);
  });

  test("a failure in the theme part does not skip the palette part", () => {
    const r = run({ [PALETTE_STORAGE_KEY]: "violet" }, { deniedKey: THEME_STORAGE_KEY });
    assert.deepEqual(r.classes, ["light"]); // the theme part falls back to the OS scheme (light here); it does not stop the palette part
    assert.equal(r.palette, "violet");
  });

  test("it is the theme script followed by the palette script, with nothing between them that could end a <script>", () => {
    assert.equal(INIT_SCRIPT, `${THEME_INIT_SCRIPT};${PALETTE_INIT_SCRIPT}`);
    assert.ok(!INIT_SCRIPT.toLowerCase().includes("</script"));
  });
});
