import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { attentionRows, formatShape, MAX_ATTENTION_ROWS, MAX_CARDS, parseShape, shapeCookieName } from "./home-shape.ts";

describe("[builder-ui] home shape", () => {
  test("rows Needs attention draws: up to five drafts, a more row past five, one row for failed runs", () => {
    assert.equal(attentionRows(0, 0), 0);
    assert.equal(attentionRows(1, 0), 1);
    assert.equal(attentionRows(2, 0), 2);
    assert.equal(attentionRows(5, 0), 5);
    assert.equal(attentionRows(6, 0), 6); // five and "and 1 more"
    assert.equal(attentionRows(6, 3), 7);
    assert.equal(attentionRows(0, 3), 1);
  });

  test("the remembered shape round-trips and anything else is nothing remembered", () => {
    assert.deepEqual(parseShape(formatShape({ attention: 6, firstSteps: true, cards: 6 })), { attention: 6, firstSteps: true, cards: 6 });
    assert.equal(formatShape({ attention: 2, firstSteps: false, cards: 5 }), "2:0:5");
    assert.deepEqual(parseShape("0:0"), { attention: 0, firstSteps: false, cards: 1 }); // an older cookie without cards: the one card of a workspace with no templates
    for (const bad of [undefined, null, "", "x", "2", "2:2", "-1:0", "2:1;a", "NaN:1", "1.5:1", "1e3:1", "0x5:1", " 2:1", "2:1 ", "2:1:", "2:1:x", "2:1:1:1", "2:1:-1", "2:1:1.5", "2:1:9999999"]) assert.equal(parseShape(bad), null, String(bad));
  });

  test("a count past the real maximum is clamped to it, so a doctored cookie cannot reserve a screen of rows", () => {
    assert.equal(MAX_ATTENTION_ROWS, 7);
    assert.deepEqual(parseShape("99:1"), { attention: 7, firstSteps: true, cards: 1 });
    assert.deepEqual(parseShape("100:0"), { attention: 7, firstSteps: false, cards: 1 });
    assert.deepEqual(parseShape("999999:1"), { attention: 7, firstSteps: true, cards: 1 });
    assert.equal(parseShape("9999999:1"), null); // longer than any count: garbage
    assert.deepEqual(parseShape("7:1"), { attention: 7, firstSteps: true, cards: 1 });
  });

  test("the template card count is clamped between one and the maximum", () => {
    assert.equal(MAX_CARDS, 24);
    assert.equal(parseShape("0:1:5")?.cards, 5);
    assert.equal(parseShape("0:1:0")?.cards, 1); // the New workflow card is always there
    assert.equal(parseShape("0:1:99")?.cards, 24);
    assert.equal(parseShape("0:1:999999")?.cards, 24);
  });

  test("the cookie name is per workspace and safe", () => {
    assert.equal(shapeCookieName("acme"), "wb-home-shape-acme");
    assert.equal(shapeCookieName("a b;c"), "wb-home-shape-a%20b%3Bc");
  });
});
