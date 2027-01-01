import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cn } from "./utils.ts";

describe("[builder-ui] class merge (cn)", () => {
  test("text-md is a font size, not a colour: it does not drop text-muted-foreground", () => {
    assert.equal(cn("text-muted-foreground", "text-md"), "text-muted-foreground text-md");
    assert.equal(cn("text-sm", "text-md"), "text-md");
  });

  test("density spacing tokens override plain sizes", () => {
    assert.equal(cn("h-8", "h-control"), "h-control");
    assert.equal(cn("px-2", "px-cell"), "px-cell");
    assert.equal(cn("w-72", "w-inspector"), "w-inspector");
  });

  test("surface-inset is a background colour", () => {
    assert.equal(cn("bg-muted", "bg-surface-inset"), "bg-surface-inset");
  });

  test("sheet widths are max-w container sizes", () => {
    assert.equal(cn("max-w-lg", "max-w-sheet-md"), "max-w-sheet-md");
  });
});
