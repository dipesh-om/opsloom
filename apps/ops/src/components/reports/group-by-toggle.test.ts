import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { currentGroupBy, reconcileGroupBy, toggleGroupBy, type PendingGroupBy } from "./group-by-toggle.ts";

const order = ["day", "vehicle", "hub", "city"];
const tog = (p: PendingGroupBy | null, value: string[], key: string, on: boolean) => toggleGroupBy(order, p, value, key, on);

describe("[ops] group by toggles", () => {
  test("several toggles before the URL catches up all count (the prop is still the first value)", () => {
    let p: PendingGroupBy | null = null;
    for (const key of ["vehicle", "hub", "city"]) p = tog(p, order, key, false);
    assert.deepEqual(currentGroupBy(p, order), ["day"]);
  });

  test("off, on, off of one key ends off; an untick removes exactly that key", () => {
    let p = tog(null, order, "hub", false);
    p = tog(p, order, "hub", true);
    p = tog(p, order, "hub", false);
    assert.deepEqual(currentGroupBy(p, order), ["day", "vehicle", "city"]);
  });

  test("the result keeps the definition order", () => {
    let p = tog(null, ["hub"], "day", true);
    p = tog(p, ["hub"], "city", true);
    assert.deepEqual(currentGroupBy(p, ["hub"]), ["day", "hub", "city"]);
  });

  test("the router shows the first push before the second lands: a third toggle still builds on the second", () => {
    let p = tog(null, order, "vehicle", false); // [day,hub,city]
    p = tog(p, order, "hub", false); // [day,city]
    const first = ["day", "hub", "city"];
    assert.deepEqual(currentGroupBy(p, first), ["day", "city"]);
    p = tog(p, first, "city", false);
    assert.deepEqual(currentGroupBy(p, first), ["day"], "the second change is not lost");
  });

  test("the URL showing the last push clears the list; Back to the old value then wins (no revived ref)", () => {
    const p = tog(null, order, "vehicle", false);
    const pushed = ["day", "hub", "city"];
    assert.equal(reconcileGroupBy(p, pushed), null);
    assert.deepEqual(currentGroupBy(reconcileGroupBy(p, pushed), order), order);
  });

  test("Reset view or a saved view moving the URL to something not pushed drops the list", () => {
    const p = tog(null, order, "vehicle", false);
    assert.equal(reconcileGroupBy(p, ["day"]), null);
    assert.deepEqual(currentGroupBy(p, ["day"]), ["day"]);
  });

  test("a push that never lands (the URL stays or moves elsewhere) does not keep the grouping ahead of the URL", () => {
    const p = tog(null, order, "vehicle", false);
    assert.deepEqual(currentGroupBy(p, order), ["day", "hub", "city"], "while the URL is still the base it is pending");
    assert.deepEqual(currentGroupBy(p, ["day", "vehicle"]), ["day", "vehicle"], "the URL moved to a value we did not push");
  });

  test("the next toggle after the URL caught up starts from the URL", () => {
    const p = tog(null, order, "vehicle", false);
    const pushed = ["day", "hub", "city"];
    const next = tog(reconcileGroupBy(p, pushed), pushed, "hub", false);
    assert.deepEqual(currentGroupBy(next, pushed), ["day", "city"]);
  });

  // A render that yields before it commits (router.push renders the new URL in a transition) must not drop the pending list:
  // the component reconciles in a layout effect (report-group-by.tsx), and the render only reads `currentGroupBy`, which does
  // not change the list. That wiring needs React and cannot run under node:test; this checks the read side is pure.
  test("reading the current grouping for a render that never commits leaves the list as it was", () => {
    const p = tog(null, order, "vehicle", false);
    const before = JSON.stringify(p);
    assert.deepEqual(currentGroupBy(p, ["day", "hub", "city"]), ["day", "hub", "city"]);
    assert.equal(JSON.stringify(p), before);
    assert.deepEqual(currentGroupBy(p, order), ["day", "hub", "city"], "the committed value is still the base: the push is still pending");
  });
});
