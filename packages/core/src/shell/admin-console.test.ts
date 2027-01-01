import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { adminConsoleVisible, loadPlatformMe, platformMeKey } from "./admin-console.ts";

describe("[platform-admin] admin console link data", () => {
  test("calls /v1/platform/me with the bearer token from getAccessToken", async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = { url: String(input), auth: new Headers(init?.headers).get("authorization") };
      return new Response(JSON.stringify({ role: "platform_admin" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const me = await loadPlatformMe({ baseUrl: "http://p.test", getAccessToken: async () => "tok-1", fetch: fetchStub });
    assert.equal(me?.role, "platform_admin");
    assert.equal(seen?.url, "http://p.test/v1/platform/me");
    assert.equal(seen?.auth, "Bearer tok-1");
  });

  test("no base URL, a rejected token source or a failed call all give null (no link)", async () => {
    assert.equal(await loadPlatformMe({ baseUrl: undefined, getAccessToken: async () => "t" }), null);
    const boom = (async () => new Response("{}", { status: 403 })) as typeof fetch;
    assert.equal(await loadPlatformMe({ baseUrl: "http://p.test", getAccessToken: async () => null, fetch: boom }), null);
  });

  test("the cached answer is per user: switching account never shows the previous user's link state", async () => {
    const qc = new QueryClient();
    const answers: Record<string, { role: "platform_admin" | null }> = { staff_user: { role: "platform_admin" }, plain_user: { role: null } };
    const read = (userId: string) => qc.fetchQuery({ queryKey: platformMeKey(userId), queryFn: async () => answers[userId]!, staleTime: 5 * 60_000 });
    assert.notDeepEqual(platformMeKey("staff_user"), platformMeKey("plain_user"));
    assert.equal(adminConsoleVisible(await read("staff_user"), "http://a.test"), true);
    assert.equal(adminConsoleVisible(await read("plain_user"), "http://a.test"), false);
    assert.equal(adminConsoleVisible(await read("staff_user"), "http://a.test"), true);
  });

  test("the link shows for a platform role and an admin origin only", () => {
    assert.equal(adminConsoleVisible({ role: "platform_admin" }, "http://a.test"), true);
    assert.equal(adminConsoleVisible({ role: "platform_admin" }, ""), false);
    assert.equal(adminConsoleVisible({ role: null }, "http://a.test"), false);
    assert.equal(adminConsoleVisible(null, "http://a.test"), false);
    assert.equal(adminConsoleVisible(undefined, "http://a.test"), false);
  });
});
