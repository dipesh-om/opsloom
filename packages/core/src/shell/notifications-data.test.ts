import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { fetchNotifications, unreadCount } from "./notifications-data.ts";

const dto = (id: string, readAt: string | null) => ({ id, readAt }) as never;

describe("[platform] sidebar notifications data", () => {
  test("fetches the workspace's newest 50 from the platform, not a permanent empty list", async () => {
    const calls: unknown[][] = [];
    const platform = {
      get: async (path: string, query?: unknown) => {
        calls.push([path, query]);
        return { items: [dto("a", null), dto("b", "2026-10-06T00:00:00Z")] } as never;
      },
    };
    const items = await fetchNotifications(platform, "ws1");
    assert.equal(items.length, 2);
    assert.deepEqual(calls, [["/v1/workspaces/ws1/notifications", { limit: 50 }]]);
  });
  test("a 404 (endpoint not deployed) is an empty bell; other errors surface", async () => {
    const fail = (status: number) => ({ get: async () => { throw new PlatformHttpError(status, "not_found" as never, "x"); } });
    assert.deepEqual(await fetchNotifications(fail(404), "ws1"), []);
    await assert.rejects(fetchNotifications(fail(500), "ws1"), PlatformHttpError);
  });
  test("counts unread", () => {
    assert.equal(unreadCount([dto("a", null), dto("b", "t"), dto("c", null)]), 2);
  });
});
