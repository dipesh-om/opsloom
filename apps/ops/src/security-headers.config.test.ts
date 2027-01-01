import assert from "node:assert/strict";
import { describe, test } from "node:test";
import nextConfig from "../next.config.ts";

/** The headers a real request to a page would receive: every rule whose source matches, later rules winning per key. */
async function headersFor(path: string): Promise<Record<string, string>> {
  const config = nextConfig("phase-development-server") as { headers?: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>> };
  const out: Record<string, string> = {};
  for (const rule of (await config.headers?.()) ?? []) {
    const re = new RegExp("^" + rule.source.replace(/:path\*/g, ".*").replace(/\//g, "\\/") + "$");
    if (re.test(path)) for (const h of rule.headers) out[h.key] = h.value;
  }
  return out;
}

describe("[security] ops response headers", () => {
  test("every page carries the framing, sniffing, referrer and permissions headers", async () => {
    const h = await headersFor("/login");
    assert.equal(h["X-Frame-Options"], "DENY");
    assert.equal(h["X-Content-Type-Options"], "nosniff");
    assert.ok(h["Referrer-Policy"]);
    assert.match(h["Content-Security-Policy"] ?? "", /frame-ancestors 'none'/);
    assert.match(h["Permissions-Policy"] ?? "", /microphone=\(\)/);
  });
  test("a content policy is sent (Report-Only unless CSP_ENFORCE is set)", async () => {
    const h = await headersFor("/login");
    assert.ok(h["Content-Security-Policy-Report-Only"] || /default-src 'self'/.test(h["Content-Security-Policy"] ?? ""));
  });
  test("no HSTS from the app itself (the front proxy owns it; local dev must not get it)", async () => {
    assert.equal((await headersFor("/login"))["Strict-Transport-Security"], undefined);
  });
});

describe("[security] ops specifics", () => {
  test("token pages keep Referrer-Policy no-referrer on top of the shared headers", async () => {
    for (const p of ["/auth/update-password", "/invite/abc"]) {
      const h = await headersFor(p);
      assert.equal(h["Referrer-Policy"], "no-referrer", p);
      assert.equal(h["X-Frame-Options"], "DENY", p);
    }
  });
  test("record entry pages may use camera and geolocation for self", async () => {
    assert.match((await headersFor("/core/tasks"))["Permissions-Policy"] ?? "", /camera=\(self\), geolocation=\(self\)/);
  });
});
