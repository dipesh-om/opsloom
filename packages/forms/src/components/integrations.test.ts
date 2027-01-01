import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createHttpExecutor } from "./executor.ts";
import { WS } from "./test-fixtures.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("[forms] renderer runtime (node)", () => {
  test("http executor posts ExecuteRequest to /v1/integrations/execute as application/json", async () => {
    const calls: Request[] = [];
    globalThis.fetch = (async (r: Request) => (calls.push(r), Response.json({ call_id: "c", ok: true, status: 200, output: {}, error: null }))) as never;
    const res = await createHttpExecutor({ baseUrl: "http://x", getAccessToken: async () => "t" })({ workspace_id: WS, operation: "mock.pincode", inputs: { pin: "560001" } });
    assert.equal(new URL(calls[0].url).pathname, "/v1/integrations/execute");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].headers.get("content-type"), "application/json");
    assert.equal(calls[0].headers.get("authorization"), "Bearer t");
    assert.deepEqual(await calls[0].json(), { workspace_id: WS, operation: "mock.pincode", inputs: { pin: "560001" } });
    assert.equal(res.ok, true);
    assert.equal(res.call_id, "c");
  });

  test("http executor turns error envelopes and network failures into ok=false results", async () => {
    globalThis.fetch = (async () => Response.json({ code: "rate_limited", message: "Slow down" }, { status: 429 })) as never;
    const exec = createHttpExecutor({ baseUrl: "http://x", getAccessToken: async () => null });
    const limited = await exec({ workspace_id: WS, operation: "mock.pincode", inputs: {} });
    assert.equal(limited.ok, false);
    assert.equal(limited.call_id, null);
    assert.equal(limited.error, "Slow down");
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as never;
    const offline = await exec({ workspace_id: WS, operation: "mock.pincode", inputs: {} });
    assert.equal(offline.ok, false);
    assert.equal(offline.error, "Network error. Check your connection");
  });
});
