import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { brandingQueryOf, loadLoginBranding, slugOfNext } from "./login-branding.ts";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })) as unknown as typeof fetch;
const opts = (fetch: typeof globalThis.fetch) => ({ baseUrl: "http://api.test", fetch });
const OK = { name: "Acme Fleet", slug: "acme", logoUrl: "https://cdn.example.com/logo.png", primaryColor: "#1d4ed8" };

describe("[ops-ui] login branding fallback (CE-A2 UI)", () => {
  test("a 429 from the lookup falls back to the default branding (null), without throwing", async () => {
    let calls = 0;
    const f = (async () => {
      calls++;
      return new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429, headers: { "retry-after": "30" } });
    }) as unknown as typeof fetch;
    assert.equal(await loadLoginBranding({ slug: "acme" }, opts(f)), null);
    assert.equal(calls, 1, "no retry: it would only add to the rate limit");
  });

  test("404, 5xx, a network error, a timeout and a malformed reply all fall back too", async () => {
    assert.equal(await loadLoginBranding({ slug: "nope" }, opts(json(404, { error: {} }))), null);
    assert.equal(await loadLoginBranding({ slug: "acme" }, opts(json(503, {}))), null);
    assert.equal(await loadLoginBranding({ slug: "acme" }, opts((async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch)), null);
    assert.equal(await loadLoginBranding({ slug: "acme" }, opts(json(200, { name: 7 }))), null);
    const hang = ((_u: unknown, init?: RequestInit) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal?.reason)))) as unknown as typeof fetch;
    const keepAlive = setTimeout(() => {}, 1000); // AbortSignal.timeout's own timer is unref'd
    assert.equal(await loadLoginBranding({ slug: "acme" }, { baseUrl: "http://api.test", fetch: hang, timeoutMs: 20 }), null);
    clearTimeout(keepAlive);
  });

  test("a good reply gives the brand; an unsafe logo or a low-contrast colour is dropped, the name kept", async () => {
    assert.deepEqual(await loadLoginBranding({ slug: "acme" }, opts(json(200, OK))), { name: "Acme Fleet", logoUrl: OK.logoUrl, primaryColor: "#1d4ed8" });
    const bad = await loadLoginBranding({ slug: "acme" }, opts(json(200, { ...OK, logoUrl: "javascript:alert(1)", primaryColor: "#ffff00" })));
    assert.deepEqual(bad, { name: "Acme Fleet", logoUrl: null, primaryColor: null });
    assert.equal((await loadLoginBranding({ slug: "acme" }, opts(json(200, { ...OK, logoUrl: "http://x.test/a.png" }))))?.logoUrl, null);
  });

  test("the request carries exactly the slug or the host, and no lookup is made without either", async () => {
    const seen: string[] = [];
    const f = (async (u: URL) => { seen.push(u.toString()); return new Response("{}", { status: 404 }); }) as unknown as typeof fetch;
    await loadLoginBranding({ slug: "acme" }, opts(f));
    await loadLoginBranding({ host: "login.acme.com" }, opts(f));
    assert.deepEqual(seen, ["http://api.test/v1/branding/login?slug=acme", "http://api.test/v1/branding/login?host=login.acme.com"]);
    assert.equal(await loadLoginBranding(null, opts(f)), null);
    assert.equal(seen.length, 2);
  });

  test("which workspace: the slug in `next`, else the request host without its port", () => {
    assert.equal(slugOfNext("/acme/t/123"), "acme");
    assert.equal(slugOfNext("/acme"), "acme");
    assert.equal(slugOfNext("//evil.com/x"), null);
    assert.equal(slugOfNext("https://evil.com/acme"), null);
    assert.equal(slugOfNext(null), null);
    assert.deepEqual(brandingQueryOf("/acme/t/1", "ops.example.com"), { slug: "acme" });
    assert.deepEqual(brandingQueryOf(null, "login.acme.com:443"), { host: "login.acme.com" });
    assert.equal(brandingQueryOf(null, null), null);
  });
});
