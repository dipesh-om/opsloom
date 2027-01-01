import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  constraintRefusal,
  constraintView,
  countLabel,
  previewMatches,
  refusalPreview,
  refusalText,
  typeChangeView,
} from "./type-change.ts";

describe("[builder-ui] type change preview", () => {
  test("failures block apply until forceNull is chosen", () =>
    assert.deepEqual(typeChangeView({ ok: false, rowCount: 10, failures: [{ rowId: "r1", value: "abc" }], warnings: [] }), {
      canApply: false,
      needsForceNull: true,
      warnLarge: false,
      sample: [{ rowId: "r1", value: "abc" }],
    }));
  test("large_table warning is surfaced", () =>
    assert.equal(typeChangeView({ ok: true, rowCount: 150_000, failures: [], warnings: ["large_table"] }).warnLarge, true));
  test("a row count above the limit warns even without the flag", () =>
    assert.equal(typeChangeView({ ok: true, rowCount: 100_001, failures: [], warnings: [] }).warnLarge, true));
  test("clean conversion can apply", () => assert.equal(typeChangeView({ ok: true, rowCount: 3, failures: [], warnings: [] }).canApply, true));
  test("violators are counted", () =>
    assert.deepEqual(constraintView({ applied: false, violators: [{ rowId: "a", value: null }, { rowId: "b", value: null }] }), {
      applied: false,
      violatorCount: 2,
    }));

  test("a preview matches only the type and choices it was made for", () => {
    const a = { type: "single_select", choices: [{ value: "a", label: "A" }] };
    assert.equal(previewMatches(a, { type: "single_select", choices: [{ value: "a", label: "A" }] }), true);
    assert.equal(previewMatches(a, { type: "single_select", choices: [{ value: "b", label: "B" }] }), false);
    assert.equal(previewMatches(a, { type: "text" }), false);
    assert.equal(previewMatches(null, { type: "text" }), false);
  });

  test("counts are samples: 20 reads as 20 or more", () => {
    assert.equal(countLabel(1, "row", "rows"), "1 row");
    assert.equal(countLabel(3, "row", "rows"), "3 rows");
    assert.equal(countLabel(20, "row", "rows"), "20 or more rows");
  });

  test("an apply-time conversion_failed rebuilds the preview from its failures", () => {
    const prev = { ok: true, rowCount: 9, failures: [], warnings: ["large_table"] };
    const r = refusalPreview("conversion_failed", { failures: [{ rowId: "r1", value: "abc" }] }, prev);
    assert.deepEqual(r, { ok: false, rowCount: 9, failures: [{ rowId: "r1", value: "abc" }], warnings: ["large_table"] });
    assert.equal(refusalPreview("conversion_failed", { failures: [] }, prev), null);
    assert.equal(refusalPreview("internal", undefined, prev), null);
  });

  test("an apply-time constraint_violators rebuilds the violators", () => {
    assert.deepEqual(constraintRefusal("constraint_violators", { violators: [{ rowId: "a", value: null }] }), {
      applied: false,
      violators: [{ rowId: "a", value: null }],
    });
    assert.equal(constraintRefusal("constraint_violators", {}), null);
    assert.equal(constraintRefusal("internal", { violators: [] }), null);
  });

  test("refusal texts", () => {
    assert.equal(refusalText("conversion_failed", { failures: [] }, "Server title", "Text", "File"), "Can't convert Text to File");
    assert.match(refusalText("invalid_options", { reason: "unique_not_allowed" }, "The options are invalid", "Text", "Checkbox"), /Unique first/);
    assert.equal(refusalText("system_column", undefined, "System columns can't be changed", "Text", "File"), "System columns can't be changed");
  });
});
