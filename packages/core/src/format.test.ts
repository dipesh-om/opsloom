import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatCurrency, formatDate, formatDateTime, formatInstantDate, formatMoney, formatNumber, relativeTime } from "./format.ts";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

describe("[platform] shared formatters", () => {
  test("relativeTime: just now under 45s or in the future, then m/h/d, then the date", () => {
    assert.equal(relativeTime(ago(5), NOW), "just now");
    assert.equal(relativeTime(ago(-30), NOW), "just now");
    assert.equal(relativeTime(ago(300), NOW), "5m ago");
    assert.equal(relativeTime(ago(3 * 3600), NOW), "3h ago");
    assert.equal(relativeTime(ago(2 * 86400), NOW), "2d ago");
    assert.equal(relativeTime(ago(9 * 86400), NOW), "2026-03-01");
    assert.equal(relativeTime("nope", NOW), "");
  });
  test("formatDate keeps the calendar day and passes other text through", () => {
    assert.match(formatDate("2026-03-10"), /10/);
    assert.equal(formatDate("soon"), "soon");
  });
  test("formatDateTime passes non-dates through", () => {
    assert.equal(formatDateTime("soon"), "soon");
    assert.notEqual(formatDateTime("2026-03-10T12:00:00Z"), "2026-03-10T12:00:00Z");
  });
  test("formatCurrency honours precision and falls back on a bad code", () => {
    assert.match(formatCurrency(1234.5, "USD", 2), /1\D?234\D50/);
    assert.equal(formatCurrency(5, "??"), "5");
  });
  test("dates read `6 Oct 2026` and `6 Oct 2026, 14:05` whatever the browser locale", () => {
    assert.equal(formatDate("2026-10-06"), "6 Oct 2026");
    assert.equal(formatDate("2026-10-06T23:30:00"), "6 Oct 2026");
    assert.equal(formatDateTime("2026-10-06T14:05:00"), "6 Oct 2026, 14:05");
    assert.equal(formatDateTime("2026-10-06T00:07:00"), "6 Oct 2026, 00:07");
  });
  test("formatInstantDate is the day of an instant, in the browser zone", () => {
    assert.equal(formatInstantDate("2026-10-06T14:05:00"), "6 Oct 2026");
    assert.equal(formatInstantDate("soon"), "soon");
  });
  test("formatNumber groups the Indian way and passes non-numbers through", () => {
    assert.equal(formatNumber(1234567), "12,34,567");
    assert.equal(formatNumber(1234.5), "1,234.5");
    assert.equal(formatNumber("12000"), "12,000");
    assert.equal(formatNumber(""), "");
    assert.equal(formatNumber(null), "");
    assert.equal(formatNumber("n/a"), "n/a");
  });
  test("formatMoney is rupees with two decimals, en-IN grouping", () => {
    assert.equal(formatMoney(1234567.5), "₹12,34,567.50");
    assert.equal(formatMoney("99"), "₹99.00");
    assert.equal(formatMoney(null), "");
    assert.equal(formatMoney("n/a"), "n/a");
    assert.equal(formatMoney(5, "??"), "5");
  });
  test("formatCurrency groups en-IN too", () => {
    assert.equal(formatCurrency(1234567.5, "INR", 2), "₹12,34,567.50");
  });
});
