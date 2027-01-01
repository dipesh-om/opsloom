import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createThemeController } from "./theme-controller.ts";
import { browserEnv } from "./theme-env.ts";

/** A window whose `localStorage` getter throws, as it does with storage denied, and a document the env can read. */
function deniedWindow() {
  const win = {
    get localStorage(): Storage {
      throw new DOMException("denied", "SecurityError");
    },
    matchMedia: () => ({ matches: true }),
    getComputedStyle: () => ({}),
  };
  const classes = new Set<string>();
  const doc = {
    documentElement: {
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        contains: (c: string) => classes.has(c),
      },
      style: { colorScheme: "" },
    },
    body: {},
    head: { appendChild() {} },
    createElement: () => ({ appendChild() {}, remove() {} }),
    createTextNode: () => ({}),
  };
  return { win: win as unknown as Window, doc: doc as unknown as Document, classes };
}

describe("[builder-ui] light and dark browser wiring", () => {
  test("building the env does not touch localStorage, so denied storage cannot throw", () => {
    const { win, doc } = deniedWindow();
    assert.doesNotThrow(() => browserEnv(win, doc));
  });

  test("with denied storage the controller still mounts and applies the OS scheme, and set() does not throw", () => {
    const { win, doc, classes } = deniedWindow();
    const states: unknown[] = [];
    const c = createThemeController(browserEnv(win, doc), (s) => states.push(s));
    assert.doesNotThrow(() => c.mount());
    assert.ok(classes.has("dark"), "OS dark applied");
    assert.doesNotThrow(() => c.set("light"));
    assert.ok(classes.has("light") && !classes.has("dark"));
  });
});
