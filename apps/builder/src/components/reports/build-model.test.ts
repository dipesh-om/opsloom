import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ReportAccessDTO, ReportRefreshDTO } from "../../lib/reports-dto.ts";
import { addScopeDimension, buildView, describeCoverageReason, refreshPollInterval, coverageView, formatEstimate, toggleGrant } from "./build-model.ts";
import { emptyDefinition, type TableMeta } from "./definition-model.ts";

const refresh = (p: Partial<ReportRefreshDTO>): ReportRefreshDTO => ({ id: "f", status: "succeeded", trigger: "build", reportId: "r", requestedBy: null, startedAt: "2026-10-04T00:30:00Z", finishedAt: "2026-10-04T00:31:00Z", rows: 1000, ms: 60000, error: null, createdAt: "2026-10-04T00:30:00Z", ...p });

describe("[builder-ui] report build panel", () => {
  test("FF11: the refresh log is a bare array (as GET /v1/reports/:id/refreshes returns it); polling reads its newest entry", () => {
    assert.equal(refreshPollInterval(undefined, false), false);
    assert.equal(refreshPollInterval([], false), false);
    assert.equal(refreshPollInterval([refresh({})], false), false);
    assert.equal(refreshPollInterval([refresh({ status: "running" }), refresh({})], false), 2000);
    assert.equal(refreshPollInterval([refresh({ status: "queued" })], false), 2000);
    assert.equal(refreshPollInterval([refresh({})], true), 2000);
  });

  test("estimate, then progress, then ready", () => {
    assert.deepEqual(buildView("draft", 1_700_000, null), { phase: "estimate", button: "Build", disabled: false, text: "About 1.7M rows. Build to read it fast." });
    assert.equal(buildView("draft", null, null).text, "Build to read this report fast.");
    assert.deepEqual(buildView("building", 1_700_000, refresh({ status: "running", finishedAt: null, rows: null })), { phase: "progress", button: "Building…", disabled: true, text: "Building…" });
    assert.deepEqual(buildView("ready", null, refresh({ rows: 52340 })), { phase: "ready", button: "Rebuild", disabled: false, text: "Ready: 52,340 rows" });
  });

  test("a failed or broken build shows its error and can be retried", () => {
    const v = buildView("broken", null, refresh({ status: "failed", rows: null, error: { code: "statement_timeout", message: "statement timeout" } }));
    assert.equal(v.phase, "failed");
    assert.match(v.text, /statement timeout/);
    assert.equal(v.disabled, false);
  });

  test("a ready report stays readable when the latest refresh failed; a queued refresh shows progress", () => {
    assert.equal(buildView("ready", null, refresh({ status: "failed", error: { code: "x", message: "boom" } })).phase, "ready");
    assert.equal(buildView("draft", null, refresh({ status: "queued", finishedAt: null })).phase, "progress");
    assert.equal(buildView("failed", null, null).phase, "failed");
  });

  test("estimates", () => {
    assert.equal(formatEstimate(850), "about 850");
    assert.equal(formatEstimate(52_340), "about 52K");
    assert.equal(formatEstimate(5_400_000), "about 5.4M");
  });
});

describe("[builder-ui] report access coverage", () => {
  const access: ReportAccessDTO = {
    grants: [{ roleKey: "ahm", actions: ["view"] }],
    overrides: [],
    coverage: [
      { roleKey: "ahm", ok: false, reasons: ["Scope variable `hub_code` has no scope dimension", "Column `odometer` is hidden"] },
      { roleKey: "ops", ok: true, reasons: [] },
    ],
  };
  test("✗ rows carry the reason; only an uncovered scope offers a fix, and no override is offered", () => {
    const rows = coverageView(access);
    assert.deepEqual(rows.map((r) => [r.roleKey, r.ok]), [["ahm", false], ["ops", true]]);
    assert.deepEqual(rows[0].reasons.map((r) => [r.message, r.fixColumn ?? null]), [["Scope variable `hub_code` has no scope dimension", "hub_code"], ["Column `odometer` is hidden", null]]);
  });

  test("server reason codes read as sentences, with no colons or codes", () => {
    for (const code of ["no_view:vehicles", "hidden_column:vehicles.odometer", "scope_unsupported:hubs", "scope_unsupported:vehicles"]) {
      const text = describeCoverageReason(code);
      assert.doesNotMatch(text, /[:_]/, text);
    }
    assert.equal(describeCoverageReason("scope_unsupported:hubs"), "This role reads only its own hubs; reports cannot limit rows by scope yet, so it would be refused.");
    assert.equal(describeCoverageReason("hidden_column:vehicles.odometer"), 'This report reads vehicles "odometer", which is hidden from this role, so it would be refused.');
    assert.equal(describeCoverageReason("Column `odometer` is hidden"), "Column `odometer` is hidden");
  });

  const METAS: TableMeta[] = [{ id: "t", key: "vehicles", name: "Vehicles", columns: [{ key: "hub_code", label: "Hub code", type: "text", linkTableId: null }] }];
  test("Add hub_code as a scope dimension", () => {
    const d = addScopeDimension(emptyDefinition("vehicles"), METAS, "hub_code");
    assert.deepEqual(d.dimensions.map((x) => [x.ref, x.scope]), [["hub_code", true]]);
    // already a dimension: it just gets the shield
    const again = addScopeDimension(d, METAS, "hub_code");
    assert.equal(again.dimensions.length, 1);
  });
});

describe("[builder-ui] report grants", () => {
  test("export needs view: turning export on adds view, turning view off drops export", () => {
    assert.deepEqual(toggleGrant([], "export"), ["view", "export"]);
    assert.deepEqual(toggleGrant(["view", "export"], "view"), []);
    assert.deepEqual(toggleGrant(["view", "export"], "export"), ["view"]);
    assert.deepEqual(toggleGrant([], "view"), ["view"]);
  });
});

describe("[builder-ui] scope fix on an existing dimension", () => {
  const METAS: TableMeta[] = [{ id: "t", key: "vehicles", name: "Vehicles", columns: [{ key: "hub_code", label: "Hub code", type: "text", linkTableId: null }] }];
  test("an unshielded dimension on the column gets the shield; a bucketed one is left and a new dimension is added", () => {
    const d = addScopeDimension(emptyDefinition("vehicles"), METAS, "hub_code");
    const off = { ...d, dimensions: d.dimensions.map((x) => ({ ...x, scope: false })) };
    assert.equal(addScopeDimension(off, METAS, "hub_code").dimensions[0].scope, true);
    const bucketed = { ...off, dimensions: off.dimensions.map((x) => ({ ...x, bucket: "day" as const })) };
    assert.equal(addScopeDimension(bucketed, METAS, "hub_code").dimensions.length, 2);
  });
});
