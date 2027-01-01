import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isSuppressed, kMinErrorText, SUPPRESSED_KEY, withSuppressed } from "./suppressed.ts";

describe("[reports] k_min suppressed cells", () => {
  const rows = [{ team: "a", n: null }, { team: "b", n: 7 }, { team: "c", n: null }];

  test("returns the rows untouched when the result has no suppressed list", () => {
    assert.equal(withSuppressed(rows, undefined), rows);
  });

  test("marks only the rows with blanked measures, by index", () => {
    const out = withSuppressed(rows, [["n"], [], ["n", "m"]]);
    assert.equal(out[1], rows[1]);
    assert.equal(isSuppressed(out[0]!, "n"), true);
    assert.equal(isSuppressed(out[1]!, "n"), false);
    assert.equal(isSuppressed(out[2]!, "m"), true);
    assert.deepEqual(out[0]![SUPPRESSED_KEY], ["n"]);
  });

  test("does not read a column keyed like a suppressed marker as suppressed", () => {
    assert.equal(isSuppressed({ suppressed: ["n"] }, "n"), false);
  });
});

describe("[reports] k_min error text", () => {
  test("names the two k_min refusals and leaves other errors alone", () => {
    assert.match(kMinErrorText({ code: "k_min_fixed_view" })!, /as saved for your role/);
    assert.match(kMinErrorText({ code: "cell_too_small" })!, /too few entries/);
    assert.equal(kMinErrorText({ code: "forbidden" }), null);
    assert.equal(kMinErrorText(new Error("x")), null);
    assert.equal(kMinErrorText(null), null);
  });
});
