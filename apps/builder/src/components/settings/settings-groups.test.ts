import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MeDTO } from "@wb/types";
import { settingsPages } from "../../lib/nav.ts";
import { settingsGroups } from "./settings-groups.ts";

const holder = (h: Partial<Pick<MeDTO, "role" | "permissions">>): Pick<MeDTO, "role" | "permissions"> => ({ role: "member", permissions: [], ...h });

describe("[builder-ui] settings menu groups", () => {
  test("three groups in the spec's order; unavailable pages and empty groups are dropped", () => {
    const all = ["workspace", "branding", "members", "invitations", "roles", "attributes", "access", "audit", "platform-access", "api-keys", "notifications", "email"] as const;
    assert.deepEqual(settingsGroups(all), [
      { label: "Workspace", pages: ["workspace", "branding", "notifications", "email"] },
      { label: "People", pages: ["members", "invitations", "roles", "attributes"] },
      { label: "Access and security", pages: ["access", "platform-access", "api-keys", "audit"] },
    ]);
    assert.deepEqual(settingsGroups(["members", "audit"]), [{ label: "People", pages: ["members"] }, { label: "Access and security", pages: ["audit"] }]);
    assert.deepEqual(settingsGroups([]), []);
  });

  test("every page of the nav appears in exactly one group (the list comes from lib/nav.ts, so a 13th page cannot vanish)", () => {
    const all = settingsPages(holder({ role: "admin" }));
    assert.ok(all.length >= 12);
    const listed = settingsGroups(all).flatMap((g) => g.pages);
    assert.equal(new Set(listed).size, all.length);
    assert.deepEqual([...listed].sort(), [...all].sort());
  });

  test("a role with only some settings pages gets only those links, in their groups", () => {
    assert.deepEqual(settingsGroups(settingsPages(holder({ permissions: ["view_audit"] }))), [{ label: "Access and security", pages: ["platform-access", "audit"] }]);
    assert.deepEqual(settingsGroups(settingsPages(holder({ permissions: ["manage_roles", "manage_integrations"] }))), [
      { label: "Workspace", pages: ["notifications", "email"] },
      { label: "People", pages: ["roles", "attributes"] },
    ]);
    assert.deepEqual(settingsGroups(settingsPages(holder({}))), []);
  });
});
