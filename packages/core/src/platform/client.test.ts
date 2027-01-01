import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPlatformClient, filenameOf, isIdempotentRoute, PlatformHttpError } from "./client.ts";

/**
 * A `document` stand-in (Rev 7 H3, Task 13h): a cookie jar seeded from `initial` (`"name=value; name2=value2"`,
 * as `document.cookie`'s getter returns it), and every assignment to `.cookie` both merges into the jar (so a
 * later read sees it, matching real `document.cookie` semantics for the name it wrote) and is recorded in `writes`.
 */
function fakeDocument(initial = ""): { doc: { cookie: string }; writes: string[] } {
  const jar = new Map<string, string>();
  for (const part of initial.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const writes: string[] = [];
  const doc = {
    get cookie(): string {
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(v: string) {
      writes.push(v);
      const [pair] = v.split(";");
      const eq = pair.indexOf("=");
      if (eq === -1) return;
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    },
  };
  return { doc, writes };
}

/** Installs a fake `document` global for the duration of `fn`, then restores whatever was there before. */
async function withDocument<T>(initial: string, fn: (h: { doc: { cookie: string }; writes: string[] }) => Promise<T>): Promise<T> {
  const g = globalThis as { document?: unknown };
  const had = Object.hasOwn(g, "document");
  const prev = g.document;
  const h = fakeDocument(initial);
  g.document = h.doc;
  try {
    return await fn(h);
  } finally {
    if (had) g.document = prev;
    else delete g.document;
  }
}

/** A fetch stand-in that records each Request and answers with `status` and a JSON `body`. */
function fake(calls: Request[], status: number, body: unknown): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(req);
    return new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("[platform] platform client", () => {
  test("sends the bearer token and parses JSON", async () => {
    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls, 200, [{ id: "w" }]) });
    assert.deepEqual(await c.get("/v1/workspaces"), [{ id: "w" }]);
    assert.equal(calls[0].headers.get("authorization"), "Bearer t");
  });

  test("getBlob sends the bearer token and returns the bytes (a BOM survives) with the file name", async () => {
    const calls: Request[] = [];
    const csv = "\uFEFFName\r\napple\r\n";
    const f: typeof fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return new Response(csv, { status: 200, headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="items-2026-09-30.csv"' } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: f });
    const { blob, filename } = await c.getBlob("/v1/tables/1/export", { search: "app" });
    assert.equal(calls[0].headers.get("authorization"), "Bearer t");
    assert.equal(calls[0].url, "http://x/v1/tables/1/export?search=app");
    assert.equal(filename, "items-2026-09-30.csv");
    assert.equal(new TextDecoder("utf-8", { ignoreBOM: true }).decode(await blob.arrayBuffer()), csv);
  });

  test("getBlob throws PlatformHttpError from the error envelope", async () => {
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake([], 403, { code: "forbidden", message: "no" }) });
    await assert.rejects(c.getBlob("/v1/tables/1/export"), (e) => e instanceof PlatformHttpError && e.status === 403 && e.code === "forbidden");
  });

  test("non-2xx throws PlatformHttpError with status, code and details", async () => {
    const c = createPlatformClient({
      baseUrl: "http://x",
      getAccessToken: async () => "t",
      fetch: fake([], 409, { code: "version_conflict", message: "m", details: { current: 1 } }),
    });
    await assert.rejects(
      c.patch("/v1/tables/1/rows/2", {}),
      (e: PlatformHttpError) =>
        e instanceof PlatformHttpError && e.status === 409 && e.code === "version_conflict" && (e.details as { current: number }).current === 1,
    );
  });

  test("query objects are encoded; undefined values are dropped", async () => {
    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => null, fetch: fake(calls, 200, {}) });
    await c.get("/v1/t", { a: "1", b: undefined });
    assert.equal(new URL(calls[0].url).search, "?a=1");
    assert.equal(calls[0].headers.get("authorization"), null);
  });

  test("client option sends x-wb-client; omitted when not set", async () => {
    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", client: "builder", fetch: fake(calls, 200, {}) });
    await c.get("/v1/workspaces");
    assert.equal(calls[0].headers.get("x-wb-client"), "builder");
    const calls2: Request[] = [];
    const c2 = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls2, 200, {}) });
    await c2.get("/v1/workspaces");
    assert.equal(calls2[0].headers.get("x-wb-client"), null);
  });

  test("JSON bodies, 204 responses and a non-envelope error body", async () => {
    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x/", getAccessToken: async () => "t", fetch: fake(calls, 204, null) });
    assert.equal(await c.post("/v1/a", { n: 1 }), undefined);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "http://x/v1/a");
    assert.equal(calls[0].headers.get("content-type"), "application/json");
    assert.deepEqual(await calls[0].json(), { n: 1 });
    await c.del("/v1/a");
    assert.equal(calls[1].method, "DELETE");
    const bad = createPlatformClient({
      baseUrl: "http://x",
      getAccessToken: async () => "t",
      fetch: async () => new Response("<html>bad gateway</html>", { status: 502 }),
    });
    await assert.rejects(bad.get("/v1/a"), (e: PlatformHttpError) => e.status === 502 && e.code === "internal");
  });

  test("[platform] one Idempotency-Key per user action, reused on network retry", async () => {
    const calls: Request[] = [];
    let failures = 1;
    const flaky: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      if (failures-- > 0) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ id: "r" }), { status: 201, headers: { "content-type": "application/json" } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: flaky });
    assert.deepEqual(await c.post("/v1/tables/T1/rows", { values: {} }), { id: "r" });
    assert.equal(calls.length, 2);
    const k1 = calls[0].headers.get("idempotency-key");
    assert.match(k1 ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(calls[1].headers.get("idempotency-key"), k1);
    assert.deepEqual(await calls[1].json(), { values: {} });
    await c.post("/v1/tables/T1/rows", { values: {} });
    const k2 = calls[2].headers.get("idempotency-key");
    assert.ok(k2 && k2 !== k1, "a second user action gets a new key");
  });

  test("[platform] Idempotency-Key only on the idempotent routes; opts.idempotencyKey overrides", async () => {
    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls, 200, {}) });
    await c.patch("/v1/tables/T1/rows/R1", { values: {} });
    await c.post("/v1/tables", { name: "x" });
    await c.get("/v1/tables/T1/rows");
    assert.deepEqual(calls.map((r) => r.headers.get("idempotency-key")), [null, null, null]);
    await c.post("/v1/runs/R1/transitions/approve", { input: {} }, { idempotencyKey: "my-key-0001" });
    await c.post("/v1/payments/manual-postings", {}, { idempotencyKey: "pay-key-0001" });
    assert.equal(calls[3].headers.get("idempotency-key"), "my-key-0001");
    assert.equal(calls[4].headers.get("idempotency-key"), "pay-key-0001");
  });

  test("[platform] isIdempotentRoute covers the 02 §3 interactive writes", () => {
    for (const [m, p] of [
      ["POST", "/v1/tables/T1/rows"],
      ["PATCH", "/v1/tables/T1/rows"],
      ["POST", "/v1/runs/R1/transitions/approve"],
      ["POST", "/v1/workflows/W1/runs"],
      ["POST", "/v1/tables/T1/rows/R1/runs/C1"],
    ] as const) assert.equal(isIdempotentRoute(m, p), true, `${m} ${p}`);
    for (const [m, p] of [
      ["GET", "/v1/tables/T1/rows"],
      ["PATCH", "/v1/tables/T1/rows/R1"],
      ["POST", "/v1/tables/T1/rows/archive"],
      ["POST", "/v1/tables/T1/rows/R1/archive"],
      ["POST", "/v1/tables"],
    ] as const) assert.equal(isIdempotentRoute(m, p), false, `${m} ${p}`);
  });

  test("[platform] keeps the highest x-wb-lsn per workspace and sends it as x-wb-min-lsn on GETs", async () => {
    const calls: Request[] = [];
    const lsns = ["0/20", "0/10"];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (new URL(req.url).pathname.startsWith("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a1")) headers["x-wb-lsn"] = lsns.shift() ?? "0/0";
      return new Response(JSON.stringify({}), { status: 200, headers });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });

    await c.post("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a1/things", { n: 1 });
    assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a1"), "0/20");
    await c.post("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a1/things", { n: 2 }); // a lower LSN never overwrites a higher one already seen
    assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a1"), "0/20");

    await c.get("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a1/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/20");

    assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a2"), null);
    await c.get("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a2/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
  });

  test("[platform] a read POST (post with read, postBlob) sends x-wb-min-lsn like a GET; any other POST does not", async () => {
    const WS = "0190a1b2-0000-7000-8000-0000000000a1";
    const calls: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json", ...(req.method === "POST" && new URL(req.url).pathname.endsWith("/things") ? { "x-wb-lsn": "0/20" } : {}) } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    await c.post(`/v1/workspaces/${WS}/things`, { n: 1 });
    await c.post(`/v1/workspaces/${WS}/things/query`, { rowIds: "a,b" }, { read: true });
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/20");
    assert.equal(await calls.at(-1)?.text(), '{"rowIds":"a,b"}');
    await c.postBlob(`/v1/workspaces/${WS}/export/query`, { rowIds: "a,b" });
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/20");
    assert.equal(calls.at(-1)?.method, "POST");
    await c.post(`/v1/workspaces/${WS}/things`, { n: 2 }); // a write is not a read: no min-lsn
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
  });

  test("[platform] entity routes: x-wb-workspace lets POST /v1/tables/T/rows feed the next GET's x-wb-min-lsn", async () => {
    const WS = "0190a1b2-0000-7000-8000-000000000001";
    const calls: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      const headers: Record<string, string> = { "content-type": "application/json", "x-wb-workspace": WS };
      if (req.method === "POST") headers["x-wb-lsn"] = "0/40";
      return new Response(JSON.stringify({}), { status: 200, headers });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    await c.post("/v1/tables/T/rows", { a: 1 });
    assert.equal(c.lsnFor(WS), "0/40");
    await c.get("/v1/tables/T/rows", { limit: 10 });
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/40");
    await c.get("/v1/tables/T"); // any path under the same /v1/tables/T prefix
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/40");
    await c.get("/v1/tables/OTHER/rows"); // another table: workspace not learned yet
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
    await c.get("/v1/runs/R");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
  });

  test("[platform] realtime raiseMinLsn(ws) reaches entity-route GETs once the prefix is learned", async () => {
    const calls: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      return new Response("{}", { status: 200, headers: { "x-wb-workspace": "W1" } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    await c.get("/v1/runs/R"); // learns /v1/runs/R -> W1
    c.raiseMinLsn("W1", "0/50");
    await c.get("/v1/runs/R/steps");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/50");
  });

  test("[platform] without x-wb-workspace an entity-route x-wb-lsn cannot be attributed and nothing is sent", async () => {
    const calls: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      return new Response("{}", { status: 200, headers: { "x-wb-lsn": "0/40" } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    await c.post("/v1/tables/T/rows", {});
    await c.get("/v1/tables/T/rows");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
  });

  test("[platform] a slug in /v1/workspaces/<slug> is never used as the LSN key: the header's id is", async () => {
    const WS = "0190a1b2-0000-7000-8000-000000000002";
    const calls: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      return new Response("{}", { status: 200, headers: { "x-wb-workspace": WS, "x-wb-lsn": "0/60" } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    await c.post("/v1/workspaces/acme/things", {});
    assert.equal(c.lsnFor("acme"), null);
    assert.equal(c.lsnFor(WS), "0/60");
    await c.get("/v1/workspaces/acme/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/60");
  });

  test("[platform] without x-wb-workspace a slug path segment is never stored as the LSN key (only a uuid is)", async () => {
    const UUID = "0190a1b2-0000-7000-8000-0000000000b1";
    const calls: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return new Response("{}", { status: 200, headers: { "x-wb-lsn": "0/70" } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    await c.post("/v1/workspaces/acme/things", {});
    assert.equal(c.lsnFor("acme"), null);
    await c.get("/v1/workspaces/acme/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
    await c.post(`/v1/workspaces/${UUID}/things`, {});
    assert.equal(c.lsnFor(UUID), "0/70");
  });

  test("[platform] the learned prefix map is bounded (500 entries, oldest evicted)", async () => {
    const WS = "0190a1b2-0000-7000-8000-0000000000b2";
    const calls: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return new Response("{}", { status: 200, headers: { "x-wb-workspace": WS } });
    };
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    for (let i = 0; i < 600; i++) await c.get(`/v1/tables/T${i}/rows`);
    c.raiseMinLsn(WS, "0/50");
    await c.get("/v1/tables/T599/rows"); // recent: still learned
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/50");
    await c.get("/v1/tables/T0/rows"); // oldest: evicted (this GET learns it again, after the header was decided)
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
  });

  test("[platform] a malformed x-wb-workspace header is ignored (cookie-name safety)", async () => {
    const fetchImpl: typeof fetch = async () => new Response("{}", { status: 200, headers: { "x-wb-workspace": "a; Path=/x", "x-wb-lsn": "0/60" } });
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
    await c.post("/v1/tables/T/rows", {});
    assert.equal(c.lsnFor("a; Path=/x"), null);
  });

  test("[platform] the highest LSN is persisted in wb_lsn_<ws> with Max-Age 300, Path /, SameSite Lax", async () => {
    await withDocument("", async ({ writes }) => {
      const fetchImpl: typeof fetch = async () =>
        new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json", "x-wb-lsn": "0/20" } });
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fetchImpl });
      await c.post("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a3/things", { n: 1 });
      assert.equal(writes.at(-1), "wb_lsn_0190a1b2-0000-7000-8000-0000000000a3=0/20; Max-Age=300; Path=/; SameSite=Lax");
      assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a3"), "0/20");
    });
  });

  test("[platform] a new client seeds its LSN store from the cookie", async () => {
    await withDocument("wb_lsn_0190a1b2-0000-7000-8000-0000000000a3=0/15; other=x", async () => {
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: async () => new Response("{}") });
      assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a3"), "0/15");
      const calls: Request[] = [];
      const c2 = createPlatformClient({
        baseUrl: "http://x",
        getAccessToken: async () => "t",
        fetch: fake(calls, 200, {}),
      });
      await c2.get("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a3/things");
      assert.equal(calls[0].headers.get("x-wb-min-lsn"), "0/15");
    });
  });

  test("[platform] a malformed seeded cookie is ignored", async () => {
    await withDocument("wb_lsn_0190a1b2-0000-7000-8000-0000000000a3=zzz", async () => {
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: async () => new Response("{}") });
      assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a3"), null);
    });
  });

  test("[platform] raiseMinLsn raises but never lowers", async () => {
    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls, 200, {}) });
    c.raiseMinLsn("0190a1b2-0000-7000-8000-0000000000a3", "0/30");
    assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a3"), "0/30");
    c.raiseMinLsn("0190a1b2-0000-7000-8000-0000000000a3", "0/10"); // lower: ignored
    assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a3"), "0/30");
    c.raiseMinLsn("0190a1b2-0000-7000-8000-0000000000a3", "nope"); // malformed: ignored
    assert.equal(c.lsnFor("0190a1b2-0000-7000-8000-0000000000a3"), "0/30");
    await c.get("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000a3/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/30");
  });

  test("[platform] raiseMinLsn also persists the rising value to the cookie in the browser", async () => {
    await withDocument("", async ({ writes }) => {
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: async () => new Response("{}") });
      c.raiseMinLsn("0190a1b2-0000-7000-8000-0000000000a3", "0/30");
      assert.equal(writes.at(-1), "wb_lsn_0190a1b2-0000-7000-8000-0000000000a3=0/30; Max-Age=300; Path=/; SameSite=Lax");
      c.raiseMinLsn("0190a1b2-0000-7000-8000-0000000000a3", "0/10"); // lower: no new write
      assert.equal(writes.length, 1);
    });
  });

  test("[platform] a network failure on a request without a key is not retried", async () => {
    let n = 0;
    const c = createPlatformClient({
      baseUrl: "http://x",
      getAccessToken: async () => "t",
      fetch: async () => {
        n++;
        throw new TypeError("fetch failed");
      },
    });
    await assert.rejects(c.post("/v1/tables", {}), TypeError);
    assert.equal(n, 1);
  });
});

describe("[platform] filenameOf", () => {
  test("plain, quoted, percent, filename*, missing", () => {
    assert.equal(filenameOf('attachment; filename=rows.csv'), "rows.csv");
    assert.equal(filenameOf('attachment; filename="my rows.csv"'), "my rows.csv");
    assert.equal(filenameOf('attachment; filename="100%.csv"'), "100%.csv");
    assert.equal(filenameOf("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.csv"), "résumé.csv");
    assert.equal(filenameOf("attachment; filename=\"fallback.csv\"; filename*=UTF-8''real%20one.csv"), "real one.csv");
    assert.equal(filenameOf("attachment; filename*=UTF-8''100%.csv"), "100%.csv");
    assert.equal(filenameOf("attachment"), null);
    assert.equal(filenameOf(null), null);
  });
});
