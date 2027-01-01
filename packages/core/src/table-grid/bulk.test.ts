import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LIMITS, PlatformHttpError, type BulkResult } from "@wb/types";
import { bulkSummary, chunkIds, failedChunk, failureLines, mergeBulk, runBulk, SEARCH_MAX_CHARS, searchIntent } from "./bulk.ts";

const ids = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);

describe("[ops-ui] searchIntent", () => {
  test("blank is no search, 1-2 characters is the hint, 3+ applies (trimmed)", () => {
    assert.deepEqual(searchIntent(""), { kind: "clear" });
    assert.deepEqual(searchIntent("   "), { kind: "clear" });
    assert.deepEqual(searchIntent("a"), { kind: "hint" });
    assert.deepEqual(searchIntent("ap"), { kind: "hint" });
    assert.deepEqual(searchIntent(" ap "), { kind: "hint" }); // blanks do not count
    assert.deepEqual(searchIntent("app"), { kind: "apply", value: "app" });
    assert.deepEqual(searchIntent("  apple pie "), { kind: "apply", value: "apple pie" });
  });
  test("a term longer than the server accepts is cut", () => {
    const r = searchIntent("x".repeat(SEARCH_MAX_CHARS + 20));
    assert.equal(r.kind === "apply" && r.value.length, SEARCH_MAX_CHARS);
  });
});

describe("[ops-ui] bulk requests", () => {
  test("chunkIds splits at the server limit and keeps order", () => {
    assert.deepEqual(chunkIds([]), []);
    assert.equal(chunkIds(ids(LIMITS.bulkMax)).length, 1);
    const c = chunkIds(ids(LIMITS.bulkMax + 1));
    assert.deepEqual(c.map((x) => x.length), [LIMITS.bulkMax, 1]);
    assert.equal(c[1][0], `r${LIMITS.bulkMax}`);
    assert.deepEqual(chunkIds(ids(5), 2), [["r0", "r1"], ["r2", "r3"], ["r4"]]);
  });

  test("runBulk merges the answers of every chunk", async () => {
    const seen: number[] = [];
    const out = await runBulk(ids(LIMITS.bulkMax + 2), async (chunk) => {
      seen.push(chunk.length);
      return { updated: chunk.slice(1), failed: [{ rowId: chunk[0], code: "not_found", message: "Not found" }] };
    });
    assert.deepEqual(seen, [LIMITS.bulkMax, 2]);
    assert.equal(out.updated.length, LIMITS.bulkMax + 2 - 2);
    assert.equal(out.failed.length, 2);
  });

  test("a request that fails as a whole fails only its rows; later chunks still go out", async () => {
    let n = 0;
    const out = await runBulk(ids(LIMITS.bulkMax + 1), async (chunk) => {
      if (n++ === 0) throw new PlatformHttpError(403, "forbidden", "You cannot do that here");
      return { updated: chunk, failed: [] };
    });
    assert.equal(out.failed.length, LIMITS.bulkMax);
    assert.deepEqual(out.failed[0], { rowId: "r0", code: "forbidden", message: "You cannot do that here" });
    assert.deepEqual(out.updated, [`r${LIMITS.bulkMax}`]);
  });

  test("failedChunk of a non-HTTP error is an internal failure with a message", () => {
    const f = failedChunk(["a"], new Error("network down"));
    assert.deepEqual(f.failed, [{ rowId: "a", code: "internal", message: "network down" }]);
    assert.equal(failedChunk(["a"], "x").failed[0].message, "The request failed");
  });

  test("mergeBulk of nothing is empty", () => {
    assert.deepEqual(mergeBulk([]), { updated: [], failed: [] });
  });
});

describe("[ops-ui] bulk result text", () => {
  const result: BulkResult = { updated: ["a", "b"], failed: [{ rowId: "c", code: "not_found", message: "Not found" }, { rowId: "d", code: "forbidden", message: "No" }] };
  test("summary", () => {
    assert.equal(bulkSummary(result), "Updated 2, failed 2");
    assert.equal(bulkSummary({ updated: ["a"], failed: [] }, "Archived"), "Archived 1, failed 0");
  });
  test("failure lines use the row label, else the id", () => {
    assert.deepEqual(failureLines(result, (id) => (id === "c" ? "cherry" : undefined)), [
      { rowId: "c", text: "cherry: Not found" },
      { rowId: "d", text: "d: No" },
    ]);
  });
});
