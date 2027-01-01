import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TermListBody } from "@wb/types";
import { isTermListShape, addBracket, addLine, moveLine, removeBracket, removeLine, setRound, toggleLineInBracket } from "./term-list-model.ts";

const base = (): TermListBody => ({
  lines: [
    { sign: -1, source: { var: "a" } },
    { sign: -1, source: { var: "b" } },
    { sign: 1, source: { var: "c" } },
    { sign: 1, source: { var: "d" } },
  ],
  brackets: [{ lines: [2, 3], when: { var: "w" } }],
  round: 2,
});
const names = (b: TermListBody) => b.lines.map((l) => (l.source as { var: string }).var).join("");

describe("[rules] term list model", () => {
  test("moving line 2 above line 0 renumbers brackets", () => {
    const b = moveLine(base(), 2, 0);
    assert.equal(names(b), "cabd");
    assert.deepEqual(b.brackets, [{ lines: [0, 3], when: { var: "w" } }]);
  });

  test("moving down keeps bracket members on their lines", () => {
    const b = moveLine(base(), 0, 3);
    assert.equal(names(b), "bcda");
    assert.deepEqual(b.brackets?.[0]?.lines, [1, 2]);
  });

  test("a no-op or out-of-range move returns the same body", () => {
    const b = base();
    assert.equal(moveLine(b, 1, 1), b);
    assert.equal(moveLine(b, 1, 9), b);
  });

  test("add inserts and shifts bracket indexes; append leaves them", () => {
    const at = addLine(base(), { sign: 1, source: { var: "x" } }, 1);
    assert.equal(names(at), "axbcd");
    assert.deepEqual(at.brackets?.[0]?.lines, [3, 4]);
    const end = addLine(base());
    assert.equal(end.lines.length, 5);
    assert.deepEqual(end.brackets?.[0]?.lines, [2, 3]);
  });

  test("remove drops the line from brackets and shifts later ones", () => {
    const b = removeLine(base(), 2);
    assert.equal(names(b), "abd");
    assert.deepEqual(b.brackets?.[0]?.lines, [2]);
    assert.deepEqual(removeLine(base(), 0).brackets?.[0]?.lines, [1, 2]);
  });

  test("edits do not mutate the input", () => {
    const b = base();
    const copy = structuredClone(b);
    moveLine(b, 3, 0);
    removeLine(b, 1);
    addLine(b, undefined, 0);
    assert.deepEqual(b, copy);
  });

  test("brackets: add, toggle lines, remove; round", () => {
    let b: TermListBody = { lines: [{ sign: 1, source: { var: "p" } }, { sign: 1, source: { var: "q" } }], round: null };
    b = addBracket(b, { var: "p" });
    b = toggleLineInBracket(b, 0, 1);
    b = toggleLineInBracket(b, 0, 0);
    assert.deepEqual(b.brackets, [{ lines: [0, 1], when: { var: "p" } }]);
    b = toggleLineInBracket(b, 0, 0);
    assert.deepEqual(b.brackets?.[0]?.lines, [1]);
    b = removeBracket(b, 0);
    assert.deepEqual(b.brackets, []);
    assert.equal(setRound(b, 4).round, 4);
  });

  test("toggling a line into a bracket removes it from other brackets", () => {
    const b = toggleLineInBracket(addBracket(base(), true), 1, 2);
    assert.deepEqual(b.brackets?.map((x) => x.lines), [[3], [2]]);
  });

  test("isTermListShape rejects malformed bodies", () => {
    assert.equal(isTermListShape(base()), true);
    assert.equal(isTermListShape({ lines: [] }), true);
    assert.equal(isTermListShape({ lines: [null] }), false);
    assert.equal(isTermListShape({ lines: [], brackets: {} }), false);
    assert.equal(isTermListShape({ lines: [], brackets: [null] }), false);
    assert.equal(isTermListShape({ lines: [], brackets: [{ when: true }] }), false);
    assert.equal(isTermListShape(null), false);
  });
});
