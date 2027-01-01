import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { effectiveState, removedNotice, sortableType } from "./effective.ts";
import type { TableViewState } from "./state.ts";
import { acc, cols } from "./fixtures.test-helpers.ts";

const base: TableViewState = { filters: [], sorts: [], search: null, viewId: null, groupBy: null };
const hiddenNotes = { columns: { ...acc.columns, notes: "hidden" as const } };

describe("[ops-ui] effective state", () => {
  test("clauses on hidden or unknown columns are dropped and counted, also without a chip", () => {
    const e = effectiveState(
      { ...base, filters: [{ column: "notes", op: "is_empty" }, { column: "stage", op: "in", value: ["a"] }, { column: "nope", op: "is_empty" }] },
      cols,
      hiddenNotes,
    );
    assert.deepEqual(e.state.filters, [{ column: "stage", op: "in", value: ["a"] }]);
    assert.equal(e.removedFilters, 2);
    assert.equal(e.removedSort, false);
  });

  test("a sort on a hidden column is dropped", () => {
    const e = effectiveState({ ...base, sorts: [{ column: "notes", dir: "asc" }] }, cols, hiddenNotes);
    assert.deepEqual(e.state.sorts, []);
    assert.equal(e.removedSort, true);
  });

  test("a sort the server would refuse is dropped", () => {
    const unsortable = cols.find((c) => !sortableType(c.type));
    if (!unsortable) return; // every fixture type sorts
    const e = effectiveState({ ...base, sorts: [{ column: unsortable.key, dir: "asc" }] }, cols, acc);
    assert.deepEqual(e.state.sorts, []);
    assert.equal(e.removedSort, true);
  });

  test("a view's state with a hidden-column clause is pruned, keeping the view id and reporting it", () => {
    const viewState: TableViewState = { filters: [{ column: "notes", op: "is_empty" }, { column: "stage", op: "in", value: ["a"] }], sorts: [], search: null, viewId: "v1", groupBy: null };
    const e = effectiveState(viewState, cols, hiddenNotes);
    assert.deepEqual(e.state, { ...viewState, filters: [{ column: "stage", op: "in", value: ["a"] }] });
    assert.equal(removedNotice(e), "1 filter was removed: column not available");
  });

  test("nothing removed: no notice", () => {
    const e = effectiveState({ ...base, filters: [{ column: "stage", op: "in", value: ["a"] }], sorts: [{ column: "amount", dir: "desc" }] }, cols, acc);
    assert.equal(removedNotice(e), null);
  });

  test("notice wording: singular, plural, sort, unreadable link", () => {
    assert.equal(removedNotice({ removedFilters: 1, removedSort: false }), "1 filter was removed: column not available");
    assert.equal(removedNotice({ removedFilters: 3, removedSort: false }), "3 filters were removed: column not available");
    assert.equal(removedNotice({ removedFilters: 0, removedSort: true }), "The sort was removed: column not available");
    assert.equal(
      removedNotice({ removedFilters: 1, removedSort: true }, ["bad_filters"]),
      "1 filter was removed: column not available. The sort was removed: column not available. The filters in this link could not be read",
    );
  });
});
