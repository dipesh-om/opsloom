import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readQuery } from "./waiting.ts";

type Call = { method: "get" | "post"; path: string; payload: unknown; opts?: unknown };
const fake = () => {
  const calls: Call[] = [];
  const platform = {
    get: async (path: string, payload?: unknown) => (calls.push({ method: "get", path, payload }), "got"),
    post: async (path: string, payload?: unknown, opts?: unknown) => (calls.push({ method: "post", path, payload, opts }), "posted"),
  };
  return { calls, platform: platform as never };
};

describe("[ops-ui] row-id list transport", () => {
  test("without a row-id list the read is the GET with the params as the query string", async () => {
    const { calls, platform } = fake();
    assert.equal(await readQuery(platform, "/v1/tables/T/rows", { limit: "100" }), "got");
    assert.deepEqual(calls, [{ method: "get", path: "/v1/tables/T/rows", payload: { limit: "100" } }]);
  });
  test("with 800 ids the read is the POST …/query with every id in the body (no GET: a URL that long is a 431)", async () => {
    const { calls, platform } = fake();
    const rowIds = Array.from({ length: 800 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`).join(",");
    assert.equal(await readQuery(platform, "/v1/tables/T/rows", { limit: "100", rowIds }), "posted");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, "post");
    assert.equal(calls[0]!.path, "/v1/tables/T/rows/query");
    assert.deepEqual(calls[0]!.opts, { read: true });
    assert.equal((calls[0]!.payload as { rowIds: string }).rowIds.split(",").length, 800);
  });
});
