import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CSP_ENFORCE_DEFAULT, cspEnforced, securityHeaders } from "./security-headers.ts";

const platformUrl = "https://api.example.test/";
const map = (o: Parameters<typeof securityHeaders>[0] = { platformUrl }) => Object.fromEntries(securityHeaders(o).map((h) => [h.key, h.value]));

describe("[security] shared response headers (builder, ops)", () => {
  test("static headers", () => {
    const h = map();
    assert.equal(h["X-Frame-Options"], "DENY");
    assert.equal(h["X-Content-Type-Options"], "nosniff");
    assert.equal(h["Referrer-Policy"], "strict-origin-when-cross-origin");
  });
  test("framing is refused with an enforced frame-ancestors, whatever the CSP mode", () => {
    assert.equal(map()["Content-Security-Policy"], "frame-ancestors 'none'");
    assert.equal(map({ platformUrl, enforce: true })["Content-Security-Policy"]?.includes("frame-ancestors 'none'"), true);
  });
  test("the full policy is Report-Only by default, enforced on request", () => {
    const ro = map();
    assert.match(ro["Content-Security-Policy-Report-Only"]!, /default-src 'self'/);
    const on = map({ platformUrl, enforce: true });
    assert.equal(on["Content-Security-Policy-Report-Only"], undefined);
    assert.match(on["Content-Security-Policy"]!, /default-src 'self'/);
  });
  test("the enforce switch defaults to report-only and reads one env flag", () => {
    assert.equal(CSP_ENFORCE_DEFAULT, false);
    assert.equal(cspEnforced({}), false);
    assert.equal(cspEnforced({ CSP_ENFORCE: "true" }), true);
    assert.equal(cspEnforced({ CSP_ENFORCE: "1" }), true);
    assert.equal(cspEnforced({ CSP_ENFORCE: "false" }), false);
    assert.equal(cspEnforced({ CSP_ENFORCE: "yes please" }), false);
  });
  test("connect-src is self plus the platform origin (http and websocket), never a wildcard", () => {
    const csp = map()["Content-Security-Policy-Report-Only"]!;
    assert.match(csp, /connect-src 'self' https:\/\/api\.example\.test wss:\/\/api\.example\.test(;|$)/);
    assert.doesNotMatch(csp, /\*/);
    assert.doesNotMatch(csp, /unsafe-eval/);
    assert.match(csp, /object-src 'none'/);
  });
  test("a missing or malformed platform URL is skipped, not widened", () => {
    assert.match(map({ platformUrl: "not a url" })["Content-Security-Policy-Report-Only"]!, /connect-src 'self';/);
  });
  test("dev allows unsafe-eval and ws:, and never sends HSTS", () => {
    const dev = map({ platformUrl: "http://127.0.0.1:3003", dev: true });
    assert.match(dev["Content-Security-Policy-Report-Only"]!, /unsafe-eval/);
    assert.equal(dev["Strict-Transport-Security"], undefined);
    assert.equal(map()["Strict-Transport-Security"], undefined);
  });
  test("Permissions-Policy: camera and geolocation for self only when asked, everything else off", () => {
    const on = map({ platformUrl, capture: true })["Permissions-Policy"]!;
    assert.match(on, /camera=\(self\)/);
    assert.match(on, /geolocation=\(self\)/);
    assert.match(on, /microphone=\(\)/);
    const off = map({ platformUrl })["Permissions-Policy"]!;
    assert.match(off, /camera=\(\)/);
    assert.match(off, /geolocation=\(\)/);
  });
});
