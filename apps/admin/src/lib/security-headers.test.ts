import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { securityHeaders } from "./security-headers.ts";

const env = { NEXT_PUBLIC_PLATFORM_URL: "http://127.0.0.1:3003/" };
const map = (e: Record<string, string | undefined> = env, dev = false) => Object.fromEntries(securityHeaders(e, { dev }).map((h) => [h.key, h.value]));

describe("[platform-admin] security headers", () => {
  test("static headers", () => {
    const h = map();
    assert.equal(h["X-Frame-Options"], "DENY");
    assert.equal(h["Referrer-Policy"], "no-referrer");
    assert.equal(h["X-Content-Type-Options"], "nosniff");
  });
  test("CSP is limited to self plus the platform origin", () => {
    const csp = map()["Content-Security-Policy"]!;
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /connect-src 'self' http:\/\/127\.0\.0\.1:3003(;|$)/);
    assert.doesNotMatch(csp, /\*/);
    assert.doesNotMatch(csp, /unsafe-eval/);
  });
  test("production never allows unsafe-eval; dev does (React refresh)", () => {
    assert.doesNotMatch(map()["Content-Security-Policy"]!, /unsafe-eval/);
    assert.match(map(env, true)["Content-Security-Policy"]!, /unsafe-eval/);
  });
  test("a missing or malformed URL is skipped, not turned into a wildcard", () => {
    const csp = map({ NEXT_PUBLIC_PLATFORM_URL: "not a url" })["Content-Security-Policy"]!;
    assert.match(csp, /connect-src 'self';/);
  });
});
