import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RowDTO } from "@wb/types";
import { findPreviewRow } from "./cached-row.ts";

const row = (id: string, amount: number) => ({ id, displayId: `R-${id}`, values: { amount } }) as unknown as RowDTO;
const q = (viewAs: string | undefined, rows: RowDTO[][]) => ({
  queryKey: ["table", "t1", "rows", { limit: "100", ...(viewAs ? { viewAs } : {}) }],
  data: { pages: rows.map((r) => ({ rows: r, nextCursor: null })) },
});

describe("[builder-ui] findPreviewRow", () => {
  it("finds the row in any loaded page of a query made as the subject", () => {
    const got = findPreviewRow([q("role:clerk", [[row("a", 1)], [row("b", 2)]])], "role:clerk", "b");
    assert.equal(got?.id, "b");
  });
  it("never answers from the admin's own rows or another subject's", () => {
    assert.equal(findPreviewRow([q(undefined, [[row("a", 99)]]), q("role:other", [[row("a", 5)]])], "role:clerk", "a"), null);
  });
  it("prefers the newest answer when several queries hold the row", () => {
    const old = { ...q("role:clerk", [[row("a", 1)]]), dataUpdatedAt: 100 };
    const fresh = { ...q("role:clerk", [[row("a", 2)]]), dataUpdatedAt: 200 };
    assert.deepEqual(findPreviewRow([old, fresh], "role:clerk", "a")?.values, { amount: 2 });
    assert.deepEqual(findPreviewRow([fresh, old], "role:clerk", "a")?.values, { amount: 2 });
  });
  it("ignores non-list data and missing rows", () => {
    assert.equal(findPreviewRow([{ queryKey: ["table", "t1", "rows", { viewAs: "role:clerk" }], data: undefined }], "role:clerk", "a"), null);
    assert.equal(findPreviewRow([q("role:clerk", [[row("a", 1)]])], "role:clerk", "zzz"), null);
  });
});
