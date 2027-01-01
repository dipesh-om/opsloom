import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";
import { PALETTE_INIT_SCRIPT, PALETTE_STORAGE_KEY, applySavedPalette, otherPalette, parsePalette } from "./palette-model.ts";

describe("[builder-ui] colour choice", () => {
  test("parsePalette accepts violet and falls back to graphite for anything else", () => {
    assert.equal(parsePalette("violet"), "violet");
    for (const raw of ["graphite", "", "VIOLET", "ink", null, undefined]) assert.equal(parsePalette(raw), "graphite");
  });

  test("otherPalette flips between the two", () => {
    assert.equal(otherPalette("violet"), "graphite");
    assert.equal(otherPalette("graphite"), "violet");
  });

  /** Runs the inline script against a fake document and storage, returning the attribute it leaves on <html>. */
  function run(stored: string | null, throws = false): string | undefined {
    const dataset: Record<string, string> = {};
    const localStorage = { getItem: (k: string) => { if (throws) throw new Error("blocked"); return k === PALETTE_STORAGE_KEY ? stored : null; } };
    vm.runInNewContext(PALETTE_INIT_SCRIPT, { document: { documentElement: { dataset } }, localStorage });
    return dataset.palette;
  }

  test("the init script sets data-palette only for a stored violet choice", () => {
    assert.equal(run("violet"), "violet");
    assert.equal(run("graphite"), undefined);
    assert.equal(run(null), undefined);
    assert.equal(run("<script>"), undefined);
  });

  test("the init script does nothing, and does not throw, when storage is blocked", () => {
    assert.equal(run("violet", true), undefined);
  });
});

describe("[builder-ui] colour choice on a page the server sent without the init script", () => {
  test("applySavedPalette puts a saved violet on <html> and leaves graphite alone", () => {
    const dataset: Record<string, string> = {};
    applySavedPalette({ getItem: (k) => (k === PALETTE_STORAGE_KEY ? "violet" : null) }, dataset);
    assert.equal(dataset.palette, "violet");
    const other: Record<string, string> = {};
    applySavedPalette({ getItem: () => null }, other);
    assert.equal(other.palette, undefined);
  });

  test("it never removes a palette that is already set, whatever storage holds (null, graphite, junk)", () => {
    for (const stored of [null, "graphite", "<x>", ""]) {
      const dataset: Record<string, string> = { palette: "violet" };
      applySavedPalette({ getItem: () => stored }, dataset);
      assert.equal(dataset.palette, "violet", String(stored));
    }
  });

  test("it does not remove a palette that is already set, and does not throw when storage is denied", () => {
    const dataset: Record<string, string> = { palette: "violet" };
    assert.doesNotThrow(() => applySavedPalette({ getItem: () => { throw new Error("blocked"); } }, dataset));
    assert.equal(dataset.palette, "violet");
  });
});
