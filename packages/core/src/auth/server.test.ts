import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fetchServerToken, fetchServerUser } from "./session-fetch.ts";

const cookies = [{ name: "__Secure-wb.session_token", value: "abc" }, { name: "wb_lsn_1", value: "0/1" }];

describe("[security] platform/server token", () => {
  test("forwards only the session cookie to ${PLATFORM_URL}/v1/auth/token and returns the token", async () => {
    const seen: Request[] = [];
    const f: typeof fetch = async (u, init) => {
      seen.push(new Request(u, init));
      return Response.json({ token: "JWT" });
    };
    assert.equal(await fetchServerToken({ platformUrl: "http://api:3003/", cookies, fetch: f }), "JWT");
    assert.equal(seen[0]!.url, "http://api:3003/v1/auth/token");
    assert.equal(seen[0]!.headers.get("cookie"), "__Secure-wb.session_token=abc");
  });

  test("no session cookie: signed out without a request", async () => {
    const f: typeof fetch = async () => {
      throw new Error("must not call");
    };
    assert.equal(await fetchServerToken({ platformUrl: "http://api", cookies: [{ name: "x", value: "y" }], fetch: f }), null);
    assert.equal(await fetchServerUser({ platformUrl: "http://api", cookies: [], fetch: f }), null);
  });

  test("401, bad body and network failure are signed-out", async () => {
    const run = (f: typeof fetch) => fetchServerToken({ platformUrl: "http://api", cookies, fetch: f });
    assert.equal(await run(async () => new Response("{}", { status: 401 })), null);
    assert.equal(await run(async () => Response.json({})), null);
    assert.equal(await run(async () => { throw new Error("down"); }), null);
  });

  test("get-session maps the Better Auth user; a null session is signed-out", async () => {
    const user = await fetchServerUser({
      platformUrl: "http://api",
      cookies,
      fetch: async () => Response.json({ session: {}, user: { id: "u1", email: "a@b.c", name: "Alice", image: null } }),
    });
    assert.deepEqual(user, { id: "u1", email: "a@b.c", name: "Alice", image: null });
    assert.equal(await fetchServerUser({ platformUrl: "http://api", cookies, fetch: async () => Response.json(null) }), null);
  });
});

import { platformSignOut } from "./session-fetch.ts";

describe("[security] sign-out", () => {
  test("posts the cookie and app Origin to /v1/auth/sign-out", async () => {
    const seen: Request[] = [];
    const ok = await platformSignOut({
      platformUrl: "http://api/",
      cookie: "wb.session_token=abc",
      origin: "http://127.0.0.1:3001",
      fetch: async (u, init) => (seen.push(new Request(u, init)), new Response("{}")),
    });
    assert.equal(ok, true);
    assert.equal(seen[0]!.method, "POST");
    assert.equal(seen[0]!.url, "http://api/v1/auth/sign-out");
    assert.equal(seen[0]!.headers.get("origin"), "http://127.0.0.1:3001");
  });

  test("a non-2xx answer or a network failure is logged without the cookie, and resolves false", async () => {
    const logs: string[] = [];
    const base = { platformUrl: "http://api", cookie: "wb.session_token=SECRET", origin: "http://o", log: (m: string) => logs.push(m) };
    assert.equal(await platformSignOut({ ...base, fetch: async () => new Response("{}", { status: 403 }) }), false);
    assert.equal(await platformSignOut({ ...base, fetch: async () => { throw new TypeError("fetch failed SECRET"); } }), false);
    assert.equal(logs.length, 2);
    assert.match(logs[0]!, /403/);
    assert.ok(logs.every((l) => !l.includes("SECRET")));
  });
});
