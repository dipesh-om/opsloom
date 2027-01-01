import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { COLUMN_KEY_RE } from "@wb/types";
import { suggestKey } from "./keys.ts";

describe("[builder-ui] key suggestion", () => {
  test("snake-cases labels", () => assert.equal(suggestKey("Purchase requests"), "purchase_requests"));
  test("strips punctuation and accents", () => assert.equal(suggestKey("Café / Vendor #1"), "cafe_vendor_1"));
  test("prefixes a leading digit", () => assert.equal(suggestKey("2024 Budget"), "k_2024_budget"));
  test("empty and symbol-only labels fall back to k_1", () => {
    assert.equal(suggestKey(""), "k_1");
    assert.equal(suggestKey("!!!"), "k_1");
  });
  test("never ends with an underscore after truncation", () => {
    const k = suggestKey(`${"a".repeat(62)} b`);
    assert.equal(k.length, 62);
    assert.match(k, COLUMN_KEY_RE);
  });
  test("always matches the column key pattern", () => {
    for (const s of ["", "!!!", "A".repeat(90), "9".repeat(90), "日本語", "  spaced   out  "]) assert.match(suggestKey(s), COLUMN_KEY_RE);
  });
});
