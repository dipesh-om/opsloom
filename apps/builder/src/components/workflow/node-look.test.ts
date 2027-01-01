import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { STATE_KIND_COLORS } from "@wb/types";
import { KIND_LABEL, nodeLook, stateDotColor } from "./node-look.ts";

describe("[builder-ui] how a state node looks", () => {
  test("no colour: the kind's suggestion decides the tone", () => {
    assert.deepEqual(nodeLook("initial", null), { label: "Start", tone: "neutral", dot: null });
    assert.deepEqual(nodeLook("normal", undefined), { label: "Step", tone: "info", dot: null });
    assert.deepEqual(nodeLook("final", ""), { label: "Done", tone: "success", dot: null });
    assert.deepEqual(nodeLook("error", null), { label: "Failed", tone: "danger", dot: null });
  });

  test("the fallback is the shared suggestion: a colourless state looks like one stored with its kind's colour", () => {
    for (const kind of ["initial", "normal", "final", "error"] as const) {
      assert.deepEqual(nodeLook(kind, null), nodeLook(kind, STATE_KIND_COLORS[kind]));
    }
    assert.equal(STATE_KIND_COLORS.initial, "#64748b");
    assert.equal(STATE_KIND_COLORS.final, "#16a34a");
  });

  test("the state's own colour wins over its kind", () => {
    assert.deepEqual(nodeLook("normal", "#d97706"), { label: "Step", tone: "warning", dot: null });
    assert.deepEqual(nodeLook("final", "#DC2626"), { label: "Done", tone: "danger", dot: null });
  });

  test("a colour outside the six shows as a dot on a neutral header", () => {
    assert.deepEqual(nodeLook("normal", "#123456"), { label: "Step", tone: "neutral", dot: "#123456" });
    assert.deepEqual(nodeLook("initial", "teal"), { label: "Start", tone: "neutral", dot: "teal" });
  });

  test("the kind labels", () => {
    assert.deepEqual(KIND_LABEL, { initial: "Start", normal: "Step", final: "Done", error: "Failed" });
  });

  test("the minimap and outline dot is the colour the header used: the token of the six, the colour as given otherwise", () => {
    assert.equal(stateDotColor("initial", null), "var(--muted-foreground)");
    assert.equal(stateDotColor("final", undefined), "var(--success)");
    assert.equal(stateDotColor("normal", "#d97706"), "var(--warning)");
    assert.equal(stateDotColor("normal", "#123456"), "#123456");
  });
});
