import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { liveColumns, shownColumns, toolbarHidden } from "./list-chrome.ts";
import { col } from "./fixtures.test-helpers.ts";

const columns = [col("name", "text", "Name", 0), col("notes", "long_text", "Notes", 1), col("amount", "number", "Amount", 2, { deletedAt: "2026-01-01T00:00:00Z" })];

describe("[ops-ui] list chrome", () => {
  test("a deleted column is not live", () => {
    assert.deepEqual(liveColumns(columns).map((c) => c.key), ["name", "notes"]);
  });

  test("a column hidden by permission is never offered (the Columns chooser and the card sort take this list)", () => {
    const r = shownColumns(liveColumns(columns), { columns: { name: "edit", notes: "hidden" } });
    assert.deepEqual(r.map((c) => c.key), ["name"]);
  });

  test("a column the access does not mention is shown; no access yet shows nothing", () => {
    assert.deepEqual(shownColumns(liveColumns(columns), { columns: {} }).map((c) => c.key), ["name", "notes"]);
    assert.deepEqual(shownColumns(liveColumns(columns), undefined), []);
  });

  test("the toolbar is hidden while rows are selected, and only then", () => {
    assert.equal(toolbarHidden(0), false);
    assert.equal(toolbarHidden(1), true);
    assert.equal(toolbarHidden(37), true);
  });
});
