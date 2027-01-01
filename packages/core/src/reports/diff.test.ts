import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { deltaSign, deltaText, diffKeyLabel, diffStatusLabel, formatExactDecimal } from "./diff.ts";

describe("[reports] diff view helpers", () => {
  test("the sign of an exact decimal comes from its text", () => {
    assert.equal(deltaSign("-0.25"), -1);
    assert.equal(deltaSign("0.001"), 1);
    assert.equal(deltaSign("0.00"), 0);
    assert.equal(deltaSign("-0.00"), 0);
    assert.equal(deltaSign("-123456789012345678901234567890.01"), -1);
    assert.equal(deltaSign(null), null);
    assert.equal(deltaSign("n/a"), null);
  });
  test("a delta shows an explicit plus for an increase and nothing when a side is missing", () => {
    const f = (v: string) => v;
    assert.equal(deltaText("3.50", f), "+3.50");
    assert.equal(deltaText("-1", f), "-1");
    assert.equal(deltaText("0.00", f), "0.00");
    assert.equal(deltaText(null, f), "");
  });
  test("labels", () => {
    assert.equal(diffKeyLabel(null), "(empty)");
    assert.equal(diffKeyLabel(""), "(blank)");
    assert.equal(diffKeyLabel("H1"), "H1");
    assert.equal(diffStatusLabel("only_b"), "Only in the other");
  });
  test("exact decimals are grouped by text, never through a float", () => {
    assert.equal(formatExactDecimal("1234567.5", { currency: true }), "₹12,34,567.50");
    assert.equal(formatExactDecimal("0.001", { currency: true }), "₹0.001");
    assert.equal(formatExactDecimal("-0.001", { currency: true }), "-₹0.001");
    assert.equal(formatExactDecimal("12345678901234567890.12", { currency: true }), "₹1,23,45,67,89,01,23,45,67,890.12");
    assert.equal(formatExactDecimal("1234567.125"), "1,234,567.125");
    assert.equal(formatExactDecimal("12.5", { suffix: "%" }), "12.5%");
    assert.equal(formatExactDecimal(" 7 "), "7");
    assert.equal(formatExactDecimal("1e3"), "1e3");
    assert.equal(formatExactDecimal(".5"), ".5");
  });
  test("a delta keeps its digits and sign through a formatter", () => {
    const f = (v: string) => formatExactDecimal(v, { currency: true });
    assert.equal(deltaText("0.001", f), "+₹0.001");
    assert.equal(deltaText("+3.50", f), "+₹3.50");
    assert.equal(deltaText("-1234.5", f), "-₹1,234.50");
    assert.equal(deltaText(" 2 ", (v) => v), "+2");
  });
  test("odd forms have no sign", () => {
    assert.equal(deltaSign(".5"), null);
    assert.equal(deltaSign("5."), null);
    assert.equal(deltaSign("1e3"), null);
    assert.equal(deltaSign(" 2.5 "), 1);
    assert.equal(deltaSign("+0.00"), 0);
  });
});
