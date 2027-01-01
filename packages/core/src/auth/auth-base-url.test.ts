import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { authBaseURL } from "./auth-base-url.ts";

describe("[security] Better Auth client base URL", () => {
  test("is absolute in the browser: the page origin plus /api/auth", () => {
    assert.equal(authBaseURL({ location: { origin: "http://127.0.0.1:3001" } }), "http://127.0.0.1:3001/api/auth");
  });
  test("is still a valid absolute URL while the module is evaluated on the server (Better Auth rejects a relative one)", () => {
    assert.ok(URL.canParse(authBaseURL(undefined)));
    assert.ok(authBaseURL(undefined).endsWith("/api/auth"));
  });
});
