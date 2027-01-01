import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

// The component imports Next and JSX, which this package's node test runner cannot load; read the source contract instead.
const src = readFileSync(new URL("./command-palette.tsx", import.meta.url), "utf8");
const ops = readFileSync(new URL("../../../../ops/src/components/shell/command-palette.tsx", import.meta.url), "utf8");
const hint = (code: string) => code.match(/<kbd className="([^"]*)"/)?.[1] ?? "";

describe("[builder-ui] command palette hint", () => {
  it("is 12 px (text-xs), never an arbitrary 10 px size", () => {
    assert.match(hint(src), /\btext-xs\b/);
    assert.doesNotMatch(src, /text-\[10px\]/);
  });
  it("looks like the ops hint: the same classes, hidden on a touch screen (no keyboard there)", () => {
    assert.deepEqual(hint(src).split(" ").sort(), hint(ops).split(" ").sort());
  });
});
