import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { callbackLocation, LINK_ERROR, sessionCookieExpiries, signOutLocation } from "./redirects.ts";

const ORIGIN = "http://127.0.0.1:3001";
const cb = (qs: string) => callbackLocation(`${ORIGIN}/auth/callback${qs}`, ORIGIN);

describe("[security] auth-routes", () => {
  test("callback redirects to a same-origin path", () => {
    assert.equal(cb("?next=%2Fw%2Facme"), `${ORIGIN}/w/acme`);
    assert.equal(cb(""), `${ORIGIN}/`);
  });

  test("callback is open-redirect safe", () => {
    for (const evil of ["//evil.example", "https://evil.example/x", "/\\evil.example", "javascript:alert(1)", "http://127.0.0.1:3001.evil.example/"]) {
      assert.equal(cb(`?next=${encodeURIComponent(evil)}`), `${ORIGIN}/`, evil);
    }
  });

  test("callback allows the other app's origin only", () => {
    assert.equal(cb(`?next=${encodeURIComponent("http://127.0.0.1:3002/w/x")}`), "http://127.0.0.1:3002/w/x");
  });

  test("a Better Auth ?error goes to /login with a message, keeping next", () => {
    const u = new URL(cb("?error=INVALID_TOKEN&next=%2Fw%2Fx"));
    assert.equal(u.pathname, "/login");
    assert.equal(u.searchParams.get("error"), LINK_ERROR);
    assert.equal(u.searchParams.get("next"), "/w/x");
  });

  test("sign-out location keeps only a same-origin path as next", () => {
    assert.equal(signOutLocation(ORIGIN, "/invite/abc"), `${ORIGIN}/login?next=%2Finvite%2Fabc`);
    assert.equal(signOutLocation(ORIGIN, "//evil.example"), `${ORIGIN}/login`);
    assert.equal(signOutLocation(ORIGIN, "https://evil.example"), `${ORIGIN}/login`);
    assert.equal(signOutLocation(ORIGIN, null), `${ORIGIN}/login`);
  });

  test("sign-out expires both cookie names; the __Secure- one is Secure; domain is applied", () => {
    const c = sessionCookieExpiries(".example.com");
    assert.deepEqual(c.map((x) => x.name), ["wb.session_token", "__Secure-wb.session_token"]);
    assert.equal(c[0]!.options.secure, false);
    assert.equal(c[1]!.options.secure, true);
    for (const x of c) {
      assert.equal(x.value, "");
      assert.equal(x.options.maxAge, 0);
      assert.equal(x.options.path, "/");
      assert.equal(x.options.domain, ".example.com");
    }
    assert.equal(sessionCookieExpiries()[0]!.options.domain, undefined);
  });
});
