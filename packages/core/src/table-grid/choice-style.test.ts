import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { choiceStyle } from "./choice-style.ts";

describe("[ops-ui] choiceStyle", () => {
  test("no colour: no style", () => assert.equal(choiceStyle(undefined), undefined));
  test("light backgrounds get dark text", () => {
    assert.equal(choiceStyle("#ffff00")?.color, "#111111");
    assert.equal(choiceStyle("#fff")?.color, "#111111");
    assert.equal(choiceStyle("#93c5fd")?.color, "#111111");
  });
  test("dark backgrounds get white text", () => {
    assert.equal(choiceStyle("#1e3a8a")?.color, "#ffffff");
    assert.equal(choiceStyle("#000")?.color, "#ffffff");
    assert.equal(choiceStyle("#7c3aed")?.color, "#ffffff");
  });
  test("mid tones pick the better side", () => {
    // #ef4444 red-500: white is 3.76:1, #111 is 4.9:1
    assert.equal(choiceStyle("#ef4444")?.color, "#111111");
  });
  test("non-hex colour keeps the background only", () => {
    assert.deepEqual(choiceStyle("rebeccapurple"), { backgroundColor: "rebeccapurple" });
  });
});
