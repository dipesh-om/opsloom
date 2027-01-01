import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { automaticOrder, moveAutomatic } from "./transition-order.ts";

const t = (id: string, priority: number, isAutomatic = true) => ({ id, key: id, priority, isAutomatic });

describe("[builder-ui] automatic transition order", () => {
  test("priority descending, then key; manual transitions are left out", () =>
    assert.deepEqual(automaticOrder([t("b", 1), t("a", 1), t("c", 5), t("m", 9, false)]).map((x) => x.id), ["c", "a", "b"]));

  test("moving later swaps places and renumbers n-1..0, returning only what changed", () =>
    assert.deepEqual(moveAutomatic([t("a", 0), t("b", 0), t("c", 0)], "a", 1), [
      { id: "b", priority: 2 },
      { id: "a", priority: 1 },
    ]));

  test("moving off either end, or a manual transition, changes nothing", () => {
    assert.deepEqual(moveAutomatic([t("a", 2), t("b", 1)], "a", -1), []);
    assert.deepEqual(moveAutomatic([t("a", 2), t("b", 1)], "b", 1), []);
    assert.deepEqual(moveAutomatic([t("a", 2), t("m", 1, false)], "m", -1), []);
  });
});
