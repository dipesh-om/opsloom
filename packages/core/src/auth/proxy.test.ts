import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hasSessionCookie, sessionCookieHeader } from "./cookies.ts";
import { loginRedirect } from "./proxy-logic.ts";

const req = (pathname: string, cookies: { name: string; value: string }[] = [], search = "") => ({ pathname, search, cookies });
const opts = { publicPaths: ["/login", "/auth", "/api"] };

describe("[security] proxy", () => {
  test("accepts both cookie names, rejects other cookies and empty values", () => {
    assert.equal(hasSessionCookie([{ name: "wb.session_token", value: "x" }]), true);
    assert.equal(hasSessionCookie([{ name: "__Secure-wb.session_token", value: "x" }]), true);
    assert.equal(hasSessionCookie([{ name: "wb.session_token", value: "" }]), false);
    assert.equal(hasSessionCookie([{ name: "sb-access-token", value: "x" }, { name: "wb_lsn_1", value: "0/1" }]), false);
  });

  test("anonymous private path redirects to /login with next (path and query)", () => {
    assert.equal(loginRedirect(req("/w/acme/runs", [], "?a=1&b=2"), opts), "/login?next=" + encodeURIComponent("/w/acme/runs?a=1&b=2"));
  });

  test("anonymous root goes to /login without next", () => {
    assert.equal(loginRedirect(req("/"), opts), "/login");
  });

  test("a session cookie (either name) passes through", () => {
    assert.equal(loginRedirect(req("/w/acme", [{ name: "wb.session_token", value: "v" }]), opts), null);
    assert.equal(loginRedirect(req("/w/acme", [{ name: "__Secure-wb.session_token", value: "v" }]), opts), null);
  });

  test("public paths and /login never redirect; prefix lookalikes do", () => {
    for (const p of ["/login", "/auth/callback", "/auth/update-password", "/api/auth/token", "/api"]) assert.equal(loginRedirect(req(p), opts), null, p);
    assert.notEqual(loginRedirect(req("/authors"), opts), null);
    assert.notEqual(loginRedirect(req("/apiary"), opts), null);
  });

  test("a stale cookie is not checked against the platform: /login stays reachable, so no redirect loop", () => {
    assert.equal(loginRedirect(req("/login", [{ name: "wb.session_token", value: "stale" }]), opts), null);
  });

  test("makes no network call", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("network call");
    }) as typeof fetch;
    try {
      loginRedirect(req("/w/x"), opts);
      loginRedirect(req("/w/x", [{ name: "wb.session_token", value: "v" }]), opts);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("sessionCookieHeader forwards only the session cookies", () => {
    assert.equal(
      sessionCookieHeader([{ name: "wb_lsn_1", value: "0/1" }, { name: "__Secure-wb.session_token", value: "abc" }, { name: "wb.session_token", value: "def" }]),
      "__Secure-wb.session_token=abc; wb.session_token=def",
    );
    assert.equal(sessionCookieHeader([{ name: "other", value: "x" }]), "");
  });
});
