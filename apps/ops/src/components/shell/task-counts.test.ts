import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { phoneBadge, shownCounts, tableCount, tasksBadge, waitingWords } from "./task-counts.ts";

// my-tasks is read one page at a time (limit 200): when more exist, a count made from that page is a floor, not the number.
describe("[ops-ui] task counts when the page of 200 was full", () => {
  test("the sidebar My tasks badge reads 200+ when more exist, the exact number when not", () => {
    assert.equal(tasksBadge(200, true), "200+");
    assert.equal(tasksBadge(7, false), "7");
    assert.equal(tasksBadge(0, false), null);
  });
  test("the phone bar reads 200+ when more exist, 99+ above 99 otherwise, the exact number below", () => {
    assert.deepEqual(phoneBadge(200, true), { text: "200+", words: "200 or more" });
    assert.deepEqual(phoneBadge(150, false), { text: "99+", words: "150" });
    assert.deepEqual(phoneBadge(7, false), { text: "7", words: "7" });
    assert.equal(phoneBadge(0, false), null);
  });
  test("a table badge reads n+ when more exist, the exact number when not, and nothing for a table with none among the 200", () => {
    assert.equal(tableCount(3, true), "3+");
    assert.equal(tableCount(3, false), "3");
    assert.equal(tableCount(0, true), null); // no number invented
    assert.equal(tableCount(0, false), null);
  });
  test("aria text says 'or more' when more exist, and the plain number otherwise", () => {
    assert.equal(waitingWords(200, true), "200 or more");
    assert.equal(waitingWords(3, true), "3 or more");
    assert.equal(waitingWords(3, false), "3");
  });
});

// wb#1016: the exact count arrives in the background and replaces the floors.
describe("[ops-ui] task counts: the exact count replaces the first page's floors", () => {
  const page = { total: 200, byTable: { t1: 120, t2: 80 }, hasMore: true };
  test("before the count arrives the numbers are the page's floors, as before", () => {
    assert.deepEqual(shownCounts(page, undefined), { total: 200, byTable: { t1: 120, t2: 80 }, floor: true });
    assert.equal(tasksBadge(200, true), "200+");
    assert.equal(tableCount(80, true), "80+");
  });
  test("after it arrives: 333 and the table's 333, no plus", () => {
    const s = shownCounts(page, { total: 333, byTable: { t1: 333 }, capped: false });
    assert.deepEqual(s, { total: 333, byTable: { t1: 333 }, floor: false });
    assert.equal(tasksBadge(s.total, s.floor), "333");
    assert.equal(tableCount(s.byTable.t1, s.floor), "333");
    assert.equal(waitingWords(s.total, s.floor), "333");
  });
  test("capped: the total reads 1,000+ and a table keeps its count with a plus; aria says 1,000 or more", () => {
    const s = shownCounts(page, { total: 1000, byTable: { t1: 700, t2: 300 }, capped: true });
    assert.equal(tasksBadge(s.total, s.floor), "1,000+");
    assert.equal(tableCount(s.byTable.t1, s.floor), "700+");
    assert.equal(waitingWords(s.total, s.floor), "1,000 or more");
    assert.deepEqual(phoneBadge(s.total, s.floor), { text: "1,000+", words: "1,000 or more" });
  });
  test("a page that was not full is already exact: no plus without a count", () => {
    assert.deepEqual(shownCounts({ total: 7, byTable: { t1: 7 }, hasMore: false }, undefined), { total: 7, byTable: { t1: 7 }, floor: false });
  });
});
