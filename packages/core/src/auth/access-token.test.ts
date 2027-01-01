import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createAccessTokenSource, getAccessToken, fetchBrowserToken, jwtExpiryMs } from "./access-token.ts";

function jwt(expSec: number | undefined, tag = "a") {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "ES256" })}.${b64({ sub: tag, ...(expSec === undefined ? {} : { exp: expSec }) })}.sig`;
}

const T0_SEC = 1_000_000_000;

function harness(tokens: (string | null | Error)[]) {
  let t = T0_SEC * 1000;
  let calls = 0;
  const source = createAccessTokenSource({
    now: () => t,
    fetchToken: async () => {
      const next = tokens[Math.min(calls++, tokens.length - 1)]!;
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { source, advance: (ms: number) => (t += ms), calls: () => calls };
}

describe("[security] getAccessToken", () => {
  test("[security] on the server it resolves null and never fetches or caches", async () => {
    const real = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return Response.json({ token: "T" });
    }) as typeof fetch;
    try {
      assert.equal(typeof window, "undefined");
      assert.equal(await getAccessToken(), null);
      assert.equal(called, false);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("jwtExpiryMs reads exp without verifying, null when unreadable", () => {
    assert.equal(jwtExpiryMs(jwt(123)), 123_000);
    assert.equal(jwtExpiryMs(jwt(undefined)), null);
    assert.equal(jwtExpiryMs("garbage"), null);
    assert.equal(jwtExpiryMs("a.%%%.c"), null);
  });

  test("[security] caches until 60 s before exp, then refreshes", async () => {
    const first = jwt(T0_SEC + 900, "first");
    const second = jwt(T0_SEC + 1800, "second");
    const h2 = harness([first, second]);
    assert.equal(await h2.source.get(), first);
    h2.advance(839_000); // 61 s left
    assert.equal(await h2.source.get(), first);
    assert.equal(h2.calls(), 1);
    h2.advance(1_000); // exactly 60 s left: refresh
    assert.equal(await h2.source.get(), second);
    assert.equal(h2.calls(), 2);
  });

  test("[security] concurrent callers share one request", async () => {
    const tok = jwt(T0_SEC + 900);
    const h2 = harness([tok]);
    const results = await Promise.all([h2.source.get(), h2.source.get(), h2.source.get()]);
    assert.deepEqual(results, [tok, tok, tok]);
    assert.equal(h2.calls(), 1);
  });

  test("[security] failure or no session resolves null and is not cached", async () => {
    const h = harness([new Error("network"), null]);
    assert.equal(await h.source.get(), null);
    assert.equal(await h.source.get(), null);
    assert.equal(h.calls(), 2);
    const tok = jwt(T0_SEC + 900);
    const h2 = harness([null, tok]);
    assert.equal(await h2.source.get(), null);
    assert.equal(await h2.source.get(), tok, "signing in later works without a reload");
  });

  test("a token with no readable exp is returned but never cached", async () => {
    const tok = jwt(undefined);
    const h = harness([tok]);
    assert.equal(await h.source.get(), tok);
    assert.equal(await h.source.get(), tok);
    assert.equal(h.calls(), 2);
  });

  test("clear() forces a refetch", async () => {
    const h2 = harness([jwt(T0_SEC + 900)]);
    await h2.source.get();
    h2.source.clear();
    await h2.source.get();
    assert.equal(h2.calls(), 2);
  });

  test("fetchBrowserToken: GET <base>/token with same-origin credentials; null on 401, bad body or throw", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const ok: typeof fetch = async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ token: "T" });
    };
    assert.equal(await fetchBrowserToken("/api/auth", ok), "T");
    assert.equal(seen[0]!.url, "/api/auth/token");
    assert.equal(seen[0]!.init?.credentials, "same-origin");
    assert.equal(await fetchBrowserToken("/api/auth", async () => new Response("{}", { status: 401 })), null);
    assert.equal(await fetchBrowserToken("/api/auth", async () => Response.json({})), null);
    assert.equal(await fetchBrowserToken("/api/auth", async () => new Response("<html>", { status: 200 })), null);
  });
});
