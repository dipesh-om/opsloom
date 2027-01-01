import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPlatformClient, PlatformHttpError } from "./client.ts";
import { breakGlassClearAttrs, breakGlassEndedMatches, breakGlassKeysToClear, initialBreakGlassFromCookies, readBreakGlassCookies, serializeBreakGlassClear } from "./bg-cookie.ts";

const WS_A = "0190a1b2-0000-7000-8000-0000000000a1";
const WS_B = "0190a1b2-0000-7000-8000-0000000000b2";
const GRANT_A = "0190a1b2-0000-7000-8000-0000000000e1";
const GRANT_B = "0190a1b2-0000-7000-8000-0000000000e2";

/** A `document` stand-in: a cookie jar seeded from `initial`, recording every write. */
function withDocument<T>(initial: string, fn: (writes: string[]) => Promise<T>): Promise<T> {
  const jar = new Map<string, string>();
  for (const part of initial.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const writes: string[] = [];
  const doc = {
    get cookie() {
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(v: string) {
      writes.push(v);
      const [pair] = v.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      if (/max-age=0/i.test(v)) jar.delete(name);
      else jar.set(name, pair.slice(eq + 1).trim());
    },
  };
  const g = globalThis as { document?: unknown };
  const had = Object.hasOwn(g, "document");
  const prev = g.document;
  g.document = doc;
  return fn(writes).finally(() => {
    if (had) g.document = prev;
    else delete g.document;
  });
}

function fake(calls: Request[], status = 200, body: unknown = {}): typeof fetch {
  return async (input, init) => {
    calls.push(new Request(input, init));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

describe("[platform-admin] break-glass header", () => {
  test("sends x-wb-break-glass when wb_bg_<ws> is set for that workspace only", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}; wb_bg_${WS_B}=${GRANT_B}; wb_bg_acme=${GRANT_A}`, async () => {
      const calls: Request[] = [];
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls) });
      await c.get(`/v1/workspaces/${WS_A}/me`);
      await c.get(`/v1/workspaces/${WS_B}/me`);
      await c.get(`/v1/workspaces/acme/me`); // a slug route (ops) picks the slug cookie
      await c.get(`/v1/workspaces/${"0190a1b2-0000-7000-8000-0000000000c3"}/me`); // no cookie: no header
      await c.get("/v1/workspaces"); // not a workspace route
      assert.equal(calls[0].headers.get("x-wb-break-glass"), GRANT_A);
      assert.equal(calls[1].headers.get("x-wb-break-glass"), GRANT_B);
      assert.equal(calls[2].headers.get("x-wb-break-glass"), GRANT_A);
      assert.equal(calls[3].headers.get("x-wb-break-glass"), null);
      assert.equal(calls[4].headers.get("x-wb-break-glass"), null);
    });
  });

  test("an entity route uses the workspace learned from x-wb-workspace; unknown with two cookies sends none", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}; wb_bg_${WS_B}=${GRANT_B}`, async () => {
      const calls: Request[] = [];
      const f: typeof fetch = async (input, init) => {
        calls.push(new Request(input, init));
        return new Response("{}", { status: 200, headers: { "content-type": "application/json", "x-wb-workspace": WS_B } });
      };
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: f });
      await c.get("/v1/tables/T1/rows");
      await c.get("/v1/tables/T1/rows");
      assert.equal(calls[0].headers.get("x-wb-break-glass"), null); // ambiguous before it is learned
      assert.equal(calls[1].headers.get("x-wb-break-glass"), GRANT_B);
    });
  });

  test("an entity route with a single cookie and nothing learned yet sends that grant", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}`, async () => {
      const calls: Request[] = [];
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls) });
      await c.get("/v1/tables/T1/rows");
      assert.equal(calls[0].headers.get("x-wb-break-glass"), GRANT_A);
    });
  });

  test("a guessed grant is not kept on another workspace's entity route: a 404 is retried without the header", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}`, async () => {
      const calls: Request[] = [];
      const f: typeof fetch = async (input, init) => {
        const req = new Request(input, init);
        calls.push(req);
        const withGrant = req.headers.has("x-wb-break-glass");
        return new Response(JSON.stringify(withGrant ? { code: "not_found", message: "x" } : { ok: true }), {
          status: withGrant ? 404 : 200,
          headers: { "content-type": "application/json", "x-wb-workspace": WS_B },
        });
      };
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: f });
      assert.deepEqual(await c.get("/v1/tables/T9/rows"), { ok: true }); // workspace B, where the caller is a plain member
      assert.equal(calls.length, 2);
      assert.equal(calls[1].headers.get("x-wb-break-glass"), null);
      await c.get("/v1/tables/T9/rows"); // learned: B has no cookie, so none is sent
      assert.equal(calls.length, 3);
      assert.equal(calls[2].headers.get("x-wb-break-glass"), null);
    });
  });

  test("a 404 with a grant that was not guessed is not retried", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}`, async () => {
      let n = 0;
      const f: typeof fetch = async () => {
        n++;
        return new Response(JSON.stringify({ code: "not_found", message: "x" }), { status: 404, headers: { "content-type": "application/json" } });
      };
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: f });
      await assert.rejects(c.get(`/v1/workspaces/${WS_A}/things`), PlatformHttpError);
      assert.equal(n, 1);
    });
  });

  test("a POST with a guessed grant is never retried on 404 (a write is not repeated)", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}`, async () => {
      const calls: Request[] = [];
      const f: typeof fetch = async (input, init) => {
        calls.push(new Request(input, init));
        return new Response(JSON.stringify({ code: "not_found", message: "x" }), { status: 404, headers: { "content-type": "application/json" } });
      };
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: f });
      await assert.rejects(c.post("/v1/tables/T9/rows", {}), PlatformHttpError);
      assert.equal(calls.length, 1);
    });
  });

  test("/v1/platform/* never gets the header", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}`, async () => {
      const calls: Request[] = [];
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls) });
      await c.get("/v1/platform/me");
      await c.get("/v1/platform/workspaces/abc");
      assert.equal(calls[0].headers.get("x-wb-break-glass"), null);
      assert.equal(calls[1].headers.get("x-wb-break-glass"), null);
    });
  });

  test("a cookie that is not a uuid is never sent; the server-seeded map works without a document", async () => {
    await withDocument(`wb_bg_${WS_A}=not-a-uuid`, async () => {
      const calls: Request[] = [];
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake(calls) });
      await c.get(`/v1/workspaces/${WS_A}/me`);
      assert.equal(calls[0].headers.get("x-wb-break-glass"), null);
    });
    const calls: Request[] = [];
    const c = createPlatformClient({
      baseUrl: "http://x",
      getAccessToken: async () => "t",
      initialBreakGlass: initialBreakGlassFromCookies([{ name: `wb_bg_${WS_A}`, value: GRANT_A }, { name: "sb-x", value: "y" }]),
      fetch: fake(calls),
    });
    await c.get(`/v1/workspaces/${WS_A}/me`);
    await c.get(`/v1/workspaces/${WS_B}/me`);
    assert.equal(calls[0].headers.get("x-wb-break-glass"), GRANT_A);
    assert.equal(calls[1].headers.get("x-wb-break-glass"), null);
  });

  test("clears the cookie on 403 break_glass_expired, and stops sending the header", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}`, async (writes) => {
      const calls: Request[] = [];
      const expired: string[] = [];
      let status = 403;
      const f: typeof fetch = async (input, init) => {
        calls.push(new Request(input, init));
        return new Response(JSON.stringify(status === 403 ? { code: "break_glass_expired", message: "ended" } : {}), { status, headers: { "content-type": "application/json" } });
      };
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: f, onBreakGlassExpired: (k) => expired.push(k) });
      await assert.rejects(c.get(`/v1/workspaces/${WS_A}/me`), (e) => e instanceof PlatformHttpError && e.code === "break_glass_expired");
      assert.deepEqual(writes, [serializeBreakGlassClear(WS_A)]);
      assert.deepEqual(expired, [WS_A]);
      status = 200;
      await c.get(`/v1/workspaces/${WS_A}/me`);
      assert.equal(calls[1].headers.get("x-wb-break-glass"), null);
    });
  });

  test("a different 403 does not clear the cookie", async () => {
    await withDocument(`wb_bg_${WS_A}=${GRANT_A}`, async (writes) => {
      const c = createPlatformClient({ baseUrl: "http://x", getAccessToken: async () => "t", fetch: fake([], 403, { code: "break_glass_read_only", message: "ro" }) });
      await assert.rejects(c.post(`/v1/workspaces/${WS_A}/x`, {}), (e) => e instanceof PlatformHttpError && e.code === "break_glass_read_only");
      assert.deepEqual(writes, []);
    });
  });

  test("cookie helpers", () => {
    assert.deepEqual(readBreakGlassCookies(`a=b; wb_bg_w1=${GRANT_A}; wb_bg_=${GRANT_B}; wb_bg_w2=zzz`), { w1: GRANT_A });
    assert.match(serializeBreakGlassClear("acme"), /^wb_bg_acme=; Max-Age=0; Path=\/; SameSite=Lax/);
    assert.throws(() => serializeBreakGlassClear("a;b"));
  });

  test("browser and server clears share one Domain rule (NEXT_PUBLIC_COOKIE_DOMAIN)", () => {
    const prev = process.env.NEXT_PUBLIC_COOKIE_DOMAIN;
    try {
      delete process.env.NEXT_PUBLIC_COOKIE_DOMAIN;
      assert.deepEqual(breakGlassClearAttrs("acme"), { name: "wb_bg_acme", path: "/" });
      assert.doesNotMatch(serializeBreakGlassClear("acme"), /Domain/);
      process.env.NEXT_PUBLIC_COOKIE_DOMAIN = ".example.com";
      assert.deepEqual(breakGlassClearAttrs("acme"), { name: "wb_bg_acme", path: "/", domain: ".example.com" });
      assert.match(serializeBreakGlassClear("acme"), /; Domain=\.example\.com$/);
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_COOKIE_DOMAIN;
      else process.env.NEXT_PUBLIC_COOKIE_DOMAIN = prev;
    }
  });

  test("breakGlassKeysToClear: the segment and its id/slug twin, not other grants", () => {
    const header = `wb_bg_${WS_A}=${GRANT_A}; wb_bg_acme=${GRANT_A}; wb_bg_${WS_B}=${GRANT_B}`;
    assert.deepEqual(breakGlassKeysToClear(header, "acme").sort(), [WS_A, "acme"].sort());
    assert.deepEqual(breakGlassKeysToClear(header, WS_A).sort(), [WS_A, "acme"].sort());
    assert.deepEqual(breakGlassKeysToClear("", "acme"), ["acme"]);
    assert.deepEqual(breakGlassKeysToClear(header, "a;b"), []);
    // an odd twin cookie name (same grant) is dropped instead of making the clear throw
    const odd = `wb_bg_acme=${GRANT_A}; wb_bg_a.b=${GRANT_A}; wb_bg_x%20y=${GRANT_A}`;
    const keys = breakGlassKeysToClear(odd, "acme");
    assert.deepEqual(keys, ["acme"]);
    for (const k of keys) breakGlassClearAttrs(k);
  });

  test("the ended event carries the grant id; a banner flips only for its own grant", async () => {
    assert.equal(breakGlassEndedMatches({ key: WS_A, grantId: GRANT_A }, { grantId: GRANT_A, workspaceId: WS_A }), true);
    assert.equal(breakGlassEndedMatches({ key: "acme", grantId: GRANT_A }, { grantId: GRANT_A, workspaceId: WS_A }), true); // slug key
    assert.equal(breakGlassEndedMatches({ key: WS_B, grantId: GRANT_B }, { grantId: GRANT_A, workspaceId: WS_A }), false);
    assert.equal(breakGlassEndedMatches({ key: WS_A }, { grantId: GRANT_A, workspaceId: WS_A }), true);
    assert.equal(breakGlassEndedMatches({ key: WS_B }, { grantId: GRANT_A, workspaceId: WS_A }), false);
    assert.equal(breakGlassEndedMatches(undefined, { grantId: GRANT_A, workspaceId: WS_A }), false);
  });
});
