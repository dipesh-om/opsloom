import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { choiceTone, dotColor } from "./choice-tone.ts";

describe("[ops-ui] choice tones", () => {
  test("the six builder colours map to tones, whatever their case", () => {
    assert.equal(choiceTone("#64748b"), "neutral");
    assert.equal(choiceTone("#2563EB"), "info");
    assert.equal(choiceTone("#16a34a"), "success");
    assert.equal(choiceTone("#d97706"), "warning");
    assert.equal(choiceTone("#DC2626"), "danger");
    assert.equal(choiceTone(" #9333ea "), "accent-2");
  });

  test("anything else has no tone", () => {
    for (const c of ["#123456", "red", "", "   ", null, undefined, "#2563eb80"]) assert.equal(choiceTone(c), null);
  });

  test("a dot uses the tone's token, a custom colour as given, and nothing when unset", () => {
    assert.equal(dotColor("#16a34a"), "var(--success)");
    assert.equal(dotColor("#dc2626"), "var(--destructive)");
    assert.equal(dotColor("#64748b"), "var(--muted-foreground)");
    assert.equal(dotColor("#2563eb"), "var(--info)");
    assert.equal(dotColor("#d97706"), "var(--warning)");
    assert.equal(dotColor("#9333ea"), "var(--accent-2)");
    assert.equal(dotColor(" teal "), "teal");
    assert.equal(dotColor(""), null);
    assert.equal(dotColor("  "), null);
    assert.equal(dotColor(undefined), null);
  });
});
