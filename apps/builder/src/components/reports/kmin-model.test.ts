import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emptyDefinition } from "./definition-model.ts";
import { commitK, floorOf, kOf, overridableMeasures, overrideErrorText, overrideSummary, parseK, percentCompanions, setOverride, setOverrideWithCompanions, type Override } from "./kmin-model.ts";
import type { ReportDefinition } from "../../lib/reports-dto.ts";

const def = {
  ...emptyDefinition("vehicles"),
  measures: [
    { key: "n", label: "N", fn: "count" },
    { key: "hrs", label: "Hours", fn: "sum", ref: { column: "hours" } },
    { key: "top", label: "Top", fn: "max", ref: { column: "hours" } },
    { key: "ok", label: "OK", fn: "count", where: [] },
    { key: "pct", label: "Pct", fn: "percent", numerator: "ok", denominator: "n" },
  ],
} as unknown as ReportDefinition;

describe("[reports] k_min override editor model", () => {
  test("only count, sum, avg and percent measures can be overridden", () => {
    assert.deepEqual(overridableMeasures(def).map((m) => m.key), ["n", "hrs", "ok", "pct"]);
  });

  test("setOverride adds, changes in place and removes; null is the workspace floor", () => {
    let o: Override[] = [];
    o = setOverride(o, "n", "viewer", 8);
    o = setOverride(o, "hrs", "viewer", null);
    assert.equal(kOf(o, "n", "viewer"), 8);
    assert.equal(kOf(o, "hrs", "viewer"), null);
    assert.equal(kOf(o, "n", "other"), undefined);
    o = setOverride(o, "n", "viewer", 12);
    assert.deepEqual(o.map((x) => x.measureKey), ["n", "hrs"]);
    assert.equal(kOf(o, "n", "viewer"), 12);
    o = setOverride(o, "n", "viewer", undefined);
    assert.deepEqual(o, [{ measureKey: "hrs", roleKey: "viewer", kMin: null }]);
  });

  test("a ratio percent brings its numerator and denominator for the same role, keeping ones already set", () => {
    assert.deepEqual(percentCompanions(def, "pct"), ["ok", "n"]);
    assert.deepEqual(percentCompanions(def, "n"), []);
    const o = setOverrideWithCompanions(def, [{ measureKey: "n", roleKey: "viewer", kMin: 9 }], "pct", "viewer", 6);
    assert.equal(kOf(o, "pct", "viewer"), 6);
    assert.equal(kOf(o, "ok", "viewer"), 6);
    assert.equal(kOf(o, "n", "viewer"), 9);
    assert.equal(kOf(o, "ok", "other"), undefined);
  });

  test("parseK: empty is the workspace floor as a number (never null); whole numbers 2 to 100; below the floor is flagged, not refused", () => {
    assert.deepEqual(parseK("  ", 5), { ok: true, value: 5 });
    assert.deepEqual(parseK("", 10), { ok: true, value: 10 });
    assert.deepEqual(parseK("5", 5), { ok: true, value: 5 });
    assert.deepEqual(parseK("3", 5), { ok: true, value: 3, belowFloor: true });
    assert.deepEqual(parseK("7", 10), { ok: true, value: 7, belowFloor: true });
    assert.equal(parseK("1", 5).ok, false);
    assert.equal(parseK("101", 5).ok, false);
    assert.equal(parseK("2.5", 5).ok, false);
    assert.equal(parseK("-4", 5).ok, false);
    assert.equal(parseK("abc", 5).ok, false);
  });

  test("floorOf reads settings.reports.kMinFloor, else the default", () => {
    assert.equal(floorOf({ reports: { kMinFloor: 10 } }), 10);
    assert.equal(floorOf({}), 5);
    assert.equal(floorOf(undefined), 5);
    assert.equal(floorOf({ reports: { kMinFloor: 1 } }), 5);
  });

  test("overrideErrorText names the server's problem codes and the guarded-definition 403; other errors give null", () => {
    const p = (...codes: string[]) => ({ details: { problems: codes.map((code) => ({ code, measureKey: "n", roleKey: "v" })) } });
    assert.match(overrideErrorText(p("override_floor"))!, /owner or admin/);
    assert.match(overrideErrorText(p("override_ratio_inputs", "duplicate_override"))!, /numerator.*already has/);
    assert.match(overrideErrorText({ details: { reason: "definition_changed_overridden" } })!, /read every column/);
    assert.equal(overrideErrorText(p("something_new")), null);
    assert.equal(overrideErrorText(new Error("x")), null);
    assert.equal(overrideErrorText(null), null);
  });

  test("overrideSummary counts roles and rows", () => {
    assert.deepEqual(overrideSummary([]), { roles: 0, rows: 0 });
    assert.deepEqual(overrideSummary([{ measureKey: "n", roleKey: "a", kMin: 5 }, { measureKey: "h", roleKey: "a", kMin: 5 }, { measureKey: "n", roleKey: "b", kMin: null }]), { roles: 2, rows: 3 });
  });

  test("commitK: blur on a measure whose blanking is off (stored null, empty field) saves nothing; it never switches blanking on", () => {
    assert.equal(commitK(true, null, "", 5), null);
    assert.equal(commitK(true, null, "   ", 5), null);
    // typing a number there is a real choice
    assert.equal(commitK(true, null, "8", 5), 8);
  });

  test("commitK: saves only a valid, changed value on a measure with blanking on", () => {
    assert.equal(commitK(true, 8, "8", 5), null); // unchanged
    assert.equal(commitK(true, 8, "9", 5), 9);
    assert.equal(commitK(true, 8, "", 5), 5); // cleared: back to the workspace floor, never null
    assert.equal(commitK(true, 5, "", 5), null); // the floor is already stored
    assert.equal(commitK(true, 8, "abc", 5), null); // invalid
    assert.equal(commitK(true, 8, "1", 5), null); // below the smallest allowed k
    assert.equal(commitK(true, 8, "3", 5), 3); // below the floor but valid: the server decides who may
    assert.equal(commitK(false, 8, "9", 5), null); // blanking not on: no field to commit
  });
});
