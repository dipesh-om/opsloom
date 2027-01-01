import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPlatformClient } from "./client.ts";
import { initialLsnFromCookies, readLsnCookies, serializeLsnCookie } from "./lsn-cookie.ts";

// Track N Task 13h (Rev 7 H3, Rev 7b F13): platformServer() reads the request's `wb_lsn_<wsid>` cookies (Next
// `cookies()`) and forwards the highest one per workspace as `x-wb-min-lsn` on GETs. `./server.ts` cannot be
// imported here: it is `"server-only"` and pulls in `next/headers` (and `../auth/server`), and this repo's
// `next` package (16.3.6) has no `exports` map for `next/headers` — it only resolves inside Next's own bundler, not
// under plain `node --test`; server-side modules are tested through their pure halves, e.g. `auth/session-fetch.ts`.
// `platformServer()` itself is a
// thin wrapper — `createPlatformClient({ initialLsn: initialLsnFromCookies(cookieStore.getAll()), ... })` — so these
// tests exercise exactly that composition and the pure cookie helpers it is built from.

/** A fetch stand-in that records each Request and answers 200 with `{}`. */
function fake(calls: Request[]): typeof fetch {
  return async (input, init) => {
    calls.push(new Request(input, init));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
}

describe("[platform] platformServer forwarding", () => {
  test("[platform] platformServer forwards the cookie as x-wb-min-lsn on GETs only", async () => {
    // what Next's cookies().getAll() returns for the incoming request
    const initialLsn = initialLsnFromCookies([
      { name: "wb_lsn_0190a1b2-0000-7000-8000-0000000000c1", value: "0/20" },
      { name: "wb_lsn_0190a1b2-0000-7000-8000-0000000000c2", value: "0/10" },
      { name: "sb-access-token", value: "irrelevant" },
    ]);
    assert.deepEqual(initialLsn, { "0190a1b2-0000-7000-8000-0000000000c1": "0/20", "0190a1b2-0000-7000-8000-0000000000c2": "0/10" });

    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", initialLsn, fetch: fake(calls) });

    await c.get("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000c1/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/20");

    await c.post("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000c1/things", { n: 1 });
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null, "not sent on a write");

    await c.get("/v1/workspaces/0190a1b2-0000-7000-8000-0000000000c2/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), "0/10");
  });

  test("(Rev 7b F13) a malformed wb_lsn cookie is ignored and not forwarded", async () => {
    const initialLsn = initialLsnFromCookies([{ name: "wb_lsn_W", value: "zzz" }]);
    assert.deepEqual(initialLsn, {});

    const calls: Request[] = [];
    const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", initialLsn, fetch: fake(calls) });
    await c.get("/v1/workspaces/W/things");
    assert.equal(calls.at(-1)?.headers.get("x-wb-min-lsn"), null);
  });
});

describe("[platform] lsn-cookie", () => {
  test("readLsnCookies parses wb_lsn_<ws> pairs and ignores everything else", () => {
    assert.deepEqual(readLsnCookies("wb_lsn_A=0/1F; wb_lsn_B=zzz; other=x; wb_lsn_=0/1"), { A: "0/1F" });
    assert.deepEqual(readLsnCookies(null), {});
    assert.deepEqual(readLsnCookies(undefined), {});
    assert.deepEqual(readLsnCookies(""), {});
  });

  test("readLsnCookies is case-insensitive on the LSN hex and decodes percent-encoding", () => {
    assert.deepEqual(readLsnCookies("wb_lsn_A=0%2Fa1"), { A: "0/a1" });
  });

  test("serializeLsnCookie refuses a workspace id that could inject cookie attributes or a bad LSN", () => {
    assert.throws(() => serializeLsnCookie("W; Domain=evil.example", "0/20"));
    assert.throws(() => serializeLsnCookie("W=x", "0/20"));
    assert.throws(() => serializeLsnCookie("W", "0/20; Path=/x"));
    assert.equal(serializeLsnCookie("0192-ab_C", "0/20"), "wb_lsn_0192-ab_C=0/20; Max-Age=300; Path=/; SameSite=Lax");
  });

  test("serializeLsnCookie: Max-Age 300, Path /, SameSite Lax, not HttpOnly", () => {
    assert.equal(serializeLsnCookie("W", "0/20"), "wb_lsn_W=0/20; Max-Age=300; Path=/; SameSite=Lax");
  });
});
