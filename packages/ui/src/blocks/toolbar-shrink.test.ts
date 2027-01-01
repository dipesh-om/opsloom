import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

// The Toolbar sits in a column next to a list that can be taller than the screen: as a flex item it must not give up height to it.
describe("[builder-ui] Toolbar root does not shrink", () => {
  test("the data-slot=toolbar element has shrink-0", () => {
    const src = readFileSync(new URL("./toolbar.tsx", import.meta.url), "utf8");
    const at = src.indexOf('data-slot="toolbar"');
    assert.ok(at > 0, "toolbar root exists");
    const root = src.slice(at, src.indexOf("\n", at));
    assert.match(root, /\bshrink-0\b/);
  });
});
