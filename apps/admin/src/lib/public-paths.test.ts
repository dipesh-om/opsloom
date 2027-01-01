import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loginRedirect } from "@wb/core/auth/proxy-logic";
import { PUBLIC_PATHS } from "./public-paths.ts";

const anon = (pathname: string) => loginRedirect({ pathname, search: "", cookies: [] }, { publicPaths: PUBLIC_PATHS });

describe('[platform-admin] console proxy public paths', () => {
  test('the Better Auth API is reachable without a session', () => {
    assert.equal(anon("/api/auth/sign-in/email"), null);
    assert.equal(anon("/api/auth/token"), null);
  });
  test('login and auth routes stay public', () => {
    assert.equal(anon("/login"), null);
    assert.equal(anon("/auth/callback"), null);
  });
  test('everything else needs a session, including look-alike prefixes', () => {
    assert.match(anon("/workspaces") ?? "", /^\/login/);
    assert.match(anon("/api/authx") ?? "", /^\/login/);
    assert.match(anon("/api/other") ?? "", /^\/login/);
  });
});
