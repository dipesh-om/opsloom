import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCount, formatRupees } from "./number-format.ts";

test("counts use lakh/crore grouping", () => {
  assert.equal(formatCount(1234567), "12,34,567");
  assert.equal(formatCount(999), "999");
});

test("currency is rupees with Indian grouping and at most two decimals", () => {
  assert.equal(formatRupees(1234567.5), "₹12,34,567.50");
  assert.equal(formatRupees("1500"), "₹1,500.00");
  assert.equal(formatRupees(null), "");
  assert.equal(formatRupees("n/a"), "n/a");
});
