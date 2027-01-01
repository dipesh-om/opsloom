import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PERMISSION_KEYS, type MeDTO } from "@wb/types";
import { NAV_GROUPS, builderNav, canOpen, sectionAccess, settingsPages, tableAccess } from "./nav.ts";

const me = (p: Partial<MeDTO>): MeDTO => ({
  workspaceId: "w",
  userId: "u",
  role: "member",
  roles: ["member"],
  permissions: [],
  attributes: {},
  ...p,
});

describe("[builder-ui] builder navigation gating", () => {
  test("owner sees every section in order", () =>
    assert.deepEqual(
      builderNav(me({ role: "owner", permissions: [...PERMISSION_KEYS] })).map((i) => i.key),
      ["home", "modules", "workflows", "forms", "functions", "rules", "reports", "integrations", "connections", "runs", "events", "settings"],
    ));

  test("an admin with no explicit permissions still sees every section", () =>
    assert.equal(builderNav(me({ role: "admin" })).length, 12));

  test("reports needs manage_reports", () => {
    assert.ok(builderNav(me({ permissions: ["manage_reports"] })).some((i) => i.key === "reports"));
    assert.ok(!builderNav(me({ permissions: ["manage_rules"] })).some((i) => i.key === "reports"));
  });

  test("a member with no permissions sees workflows and runs only", () =>
    assert.deepEqual(
      builderNav(me({})).map((i) => i.key),
      ["home", "workflows", "runs"],
    ));

  test("each section gates on its permission", () => {
    assert.ok(builderNav(me({ permissions: ["manage_tables"] })).some((i) => i.key === "modules"));
    assert.ok(builderNav(me({ permissions: ["manage_modules"] })).some((i) => i.key === "modules"));
    assert.ok(builderNav(me({ permissions: ["manage_access"] })).some((i) => i.key === "modules"));
    assert.ok(builderNav(me({ permissions: ["manage_forms"] })).some((i) => i.key === "forms"));
    assert.ok(builderNav(me({ permissions: ["manage_functions"] })).some((i) => i.key === "functions"));
    assert.ok(builderNav(me({ permissions: ["manage_rules"] })).some((i) => i.key === "rules"));
    assert.ok(builderNav(me({ permissions: ["publish_rules"] })).some((i) => i.key === "rules"));
    assert.ok(builderNav(me({ permissions: ["manage_integrations"] })).some((i) => i.key === "integrations"));
    assert.ok(builderNav(me({ permissions: ["manage_inflow"] })).some((i) => i.key === "connections"));
    assert.ok(builderNav(me({ permissions: ["view_inflow_runs"] })).some((i) => i.key === "connections"));
    assert.ok(builderNav(me({ permissions: ["run_inflow_import"] })).some((i) => i.key === "connections"));
    assert.ok(builderNav(me({ permissions: ["monitor_runs"] })).some((i) => i.key === "events"));
    for (const p of ["manage_workspace", "invite_members", "manage_members", "manage_roles", "view_audit"] as const)
      assert.ok(builderNav(me({ permissions: [p] })).some((i) => i.key === "settings"), p);
    assert.ok(!builderNav(me({ permissions: ["manage_forms"] })).some((i) => i.key === "functions"));
    assert.ok(!builderNav(me({ permissions: ["design_workflows"] })).some((i) => i.key === "modules"));
    assert.ok(!builderNav(me({ permissions: ["export_data"] })).some((i) => i.key === "settings"));
  });

  test("labels and hrefs are relative to the workspace base", () => {
    const items = builderNav(me({ role: "owner" }), "/w/acme");
    assert.deepEqual(
      items.map((i) => i.label),
      ["Home", "Modules", "Workflows", "Forms", "Functions", "Rules", "Reports", "API connectors", "Data sources", "Runs", "Events", "Settings"],
    );
    assert.equal(items.find((i) => i.key === "home")?.href, "/w/acme");
    assert.equal(items.find((i) => i.key === "modules")?.href, "/w/acme/modules");
    assert.equal(items.find((i) => i.key === "runs")?.href, "/w/acme/runs");
    assert.equal(builderNav(me({})).find((i) => i.key === "workflows")?.href, "/workflows");
  });

  test("the settings link opens the first settings page the caller can open", () => {
    const href = (p: MeDTO) => builderNav(p, "/w/x").find((i) => i.key === "settings")?.href;
    assert.equal(href(me({ role: "owner" })), "/w/x/settings/workspace");
    assert.equal(href(me({ permissions: ["invite_members"] })), "/w/x/settings/members");
    assert.equal(href(me({ permissions: ["manage_roles"] })), "/w/x/settings/roles");
    assert.equal(href(me({ permissions: ["view_audit"] })), "/w/x/settings/audit");
    assert.deepEqual(settingsPages(me({ permissions: ["invite_members"] })), ["members", "invitations"]);
    assert.deepEqual(settingsPages(me({ permissions: ["manage_roles"] })), ["roles", "attributes"]);
    assert.deepEqual(settingsPages(me({ role: "admin" })), ["workspace", "branding", "members", "invitations", "roles", "attributes", "access", "audit", "platform-access", "api-keys", "notifications", "email"]);
    assert.deepEqual(settingsPages(me({})), []);
  });

  test("[api-keys] API keys are for the workspace owner and admins only, whatever permissions a member holds", () => {
    assert.ok(settingsPages(me({ role: "owner" })).includes("api-keys"));
    assert.ok(settingsPages(me({ role: "admin" })).includes("api-keys"));
    const every = ["manage_workspace", "invite_members", "manage_members", "manage_roles", "view_audit"] as const;
    assert.ok(!settingsPages(me({ permissions: [...every] })).includes("api-keys"));
  });

  test("[builder-ui] the Access overview settings page needs manage_access and opens Settings for a holder", () => {
    assert.deepEqual(settingsPages(me({ permissions: ["manage_access"] })), ["access"]);
    assert.equal(builderNav(me({ permissions: ["manage_access"] }), "/w/x").find((i) => i.key === "settings")?.href, "/w/x/settings/access");
    assert.ok(!settingsPages(me({ permissions: ["manage_roles"] })).includes("access"));
  });

  test("[notifications] the Notifications settings page needs manage_integrations and opens Settings for a holder", () => {
    assert.deepEqual(settingsPages(me({ permissions: ["manage_integrations"] })), ["notifications", "email"]);
    assert.equal(builderNav(me({ permissions: ["manage_integrations"] }), "/w/x").find((i) => i.key === "settings")?.href, "/w/x/settings/notifications");
    assert.ok(!settingsPages(me({ permissions: ["manage_members"] })).includes("notifications"));
  });

  test("[platform-admin] the Platform access entry sits inside Settings and appears for view_audit holders only", () => {
    assert.deepEqual(settingsPages(me({ permissions: ["view_audit"] })), ["audit", "platform-access"]);
    for (const p of ["manage_workspace", "invite_members", "manage_members", "manage_roles"] as const)
      assert.ok(!settingsPages(me({ permissions: [p] })).includes("platform-access"), p);
    assert.ok(settingsPages(me({ role: "owner" })).includes("platform-access"));
    // not a top-level link: no top-level link is added and Settings' own href is unchanged
    assert.ok(!builderNav(me({ role: "owner" })).some((i) => i.key.includes("platform")));
    assert.equal(builderNav(me({ permissions: ["view_audit"] }), "/w/x").find((i) => i.key === "settings")?.href, "/w/x/settings/audit");
  });

  test("canOpen gates sections outside the caller's nav", () => {
    const carol = me({});
    assert.equal(canOpen(carol, "workflows"), true);
    assert.equal(canOpen(carol, "modules"), false);
    assert.equal(canOpen(carol, "runs"), true);
    assert.equal(canOpen(me({ permissions: ["manage_reports"] }), "reports"), true);
    assert.equal(canOpen(me({ role: "admin" }), "reports"), true);
    assert.equal(canOpen(carol, "reports"), false);
  });
});

describe("[builder-ui] table page gate (H-ACC-1)", () => {
  test("the modules gate opens every tab", () => {
    for (const tab of ["columns", "data", "checks", "workflows", "inflow", "access"] as const)
      assert.equal(tableAccess(me({ permissions: ["manage_tables"] }), tab), "full");
  });

  test("an inflow permission opens the Inflow tab alone", () => {
    for (const p of ["view_inflow_runs", "manage_inflow", "run_inflow_import"] as const) {
      assert.equal(tableAccess(me({ permissions: [p] }), "inflow"), "inflow");
      for (const tab of ["columns", "data", "checks", "workflows", "access"] as const) assert.equal(tableAccess(me({ permissions: [p] }), tab), null);
    }
  });

  test("a member with neither gate opens nothing", () => {
    for (const tab of ["columns", "inflow"] as const) assert.equal(tableAccess(me({ permissions: ["manage_reports"] }), tab), null);
  });
});

describe("[builder-ui] no-access copy", () => {
  test("sectionAccess names the section and the permissions that open it", () => {
    assert.deepEqual(sectionAccess("forms"), { label: "Forms", permissions: ["manage_forms"] });
    assert.deepEqual(sectionAccess("workflows").permissions, []);
  });

  test("a member with no permissions always has Home, the workspace root, as the first section", () =>
    assert.equal(builderNav(me({}), "/w/x")[0]?.href, "/w/x"));
});

describe("[builder-ui] sidebar groups", () => {
  test("every section sits in exactly one group, in nav order", () => {
    const grouped = NAV_GROUPS.flatMap((g) => g.keys);
    const all = builderNav(me({ role: "owner", permissions: [...PERMISSION_KEYS] })).map((i) => i.key);
    assert.deepEqual(grouped, all);
  });
});
