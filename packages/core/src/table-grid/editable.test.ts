import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { cellEditable, lockedByState } from "./editable.ts";

const base = { draft: false, canCreate: true, creating: false, canEditTable: true };

describe("[ops-ui] cell editability", () => {
  test("a cell of an existing row opens its editor when the reader may edit the table", () => {
    assert.equal(cellEditable({}, "amount", base), true);
    assert.equal(cellEditable({}, "amount", { ...base, canEditTable: false }), false);
  });
  test("a column the row's state locks opens no editor; other columns of the row still do", () => {
    const row = { locked: ["amount"] };
    assert.equal(lockedByState(row, "amount"), true);
    assert.equal(cellEditable(row, "amount", base), false);
    assert.equal(cellEditable(row, "name", base), true);
  });
  test("a column a HIDDEN state lock dropped from the row (listed in locked, no value in values) renders read-only, not as an empty editor", () => {
    const row = { locked: ["amount"], values: { name: "n" } };
    assert.equal(cellEditable(row, "amount", base), false);
    assert.equal(cellEditable(row, "name", base), true);
  });
  test("a draft row follows create, not the locks of a saved row", () => {
    assert.equal(cellEditable({ locked: ["amount"] }, "amount", { ...base, draft: true }), true);
    assert.equal(cellEditable({}, "amount", { ...base, draft: true, creating: true }), false);
    assert.equal(cellEditable({}, "amount", { ...base, draft: true, canCreate: false }), false);
  });
});

describe("[ops-ui] the grid uses the state-lock rules (wb#712)", () => {
  // No render harness for TableGrid: pin that its columns are built from `cellEditable`/`lockedByState`, whose rules the
  // tests above cover, so a locked cell's `editable(row)` is false and it shows the lock.
  const src = readFileSync(new URL("./table-grid.tsx", import.meta.url), "utf8");
  const columns = src.slice(src.indexOf("const gridColumns"), src.indexOf("const columnBadge"));
  test("a column's editable(row) is cellEditable for that row and column, with the draft and table rights", () => {
    assert.match(columns, /editable: editable \? \(row: RowDTO\) => cellEditable\(row, col\.key, \{ draft: isDraftRow\(row\), canCreate, creating, canEditTable \}\) : undefined,/);
  });
  test("a locked cell of a saved row shows the lock (with an accessible name)", () => {
    assert.match(columns, /if \(!editable \|\| isDraftRow\(row\) \|\| !lockedByState\(row, col\.key\)\) return content;/);
    assert.match(columns, /<LockIcon role="img"[^>]*aria-label="Locked in the current state"/);
  });
});
