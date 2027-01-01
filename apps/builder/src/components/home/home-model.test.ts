import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import type { NavKey } from "@/lib/nav";
import { cappedCount, failedLastDay, firstSteps, homeTiles, liveOnly, readableCode, recentPhrase, recentRow, showsFirstSteps, unpublishedDrafts } from "./home-model.ts";

const all = new Set<NavKey>(["modules", "workflows", "forms", "rules"]);

describe("[builder-ui] home model", () => {
  test("tiles follow what the person may open", () => {
    const data = { modules: [{ tables: 3 }, { tables: 5 }], workflows: [{ draftVersionId: "d" }, { draftVersionId: null }, { draftVersionId: null }], forms: [1, 2, 3, 4, 5], rules: [1, 2, 3, 4] };
    assert.deepEqual(homeTiles(all, data), [
      { key: "modules", count: "2", sub: "8 tables" },
      { key: "workflows", count: "3", sub: "1 draft" },
      { key: "forms", count: "5" },
      { key: "rules", count: "4" },
    ]);
    assert.deepEqual(homeTiles(new Set<NavKey>(["workflows"]), data).map((t) => t.key), ["workflows"]);
    assert.deepEqual(homeTiles(all, { workflows: [] }), [{ key: "workflows", count: "0" }]);
  });

  test("drafts and yesterday's failures", () => {
    assert.deepEqual(unpublishedDrafts([{ name: "A", draftVersionId: "x" }, { name: "B", draftVersionId: null }]).map((w) => w.name), ["A"]);
    const now = new Date("2026-11-19T12:00:00Z");
    assert.deepEqual(failedLastDay([{ updatedAt: "2026-11-19T10:00:00Z" }, { updatedAt: "2026-11-18T13:00:00Z" }, { updatedAt: "2026-11-17T09:00:00Z" }], false, now), { count: 2, capped: false });
    assert.deepEqual(failedLastDay([{ updatedAt: "2026-11-19T10:00:00Z" }], true, now), { count: 1, capped: true });
    assert.equal(failedLastDay([{ updatedAt: "2026-11-18T12:00:00Z" }], false, now).count, 1); // exactly 24 hours ago is still in
    assert.equal(failedLastDay([{ updatedAt: "2026-11-18T11:59:59Z" }], false, now).count, 0);
  });

  test("first steps: shown until done, then never again", () => {
    const none = firstSteps({ modules: [], workflows: [], forms: [], runs: [] });
    assert.deepEqual(none, { module: false, workflow: false, form: false, run: false });
    assert.equal(firstSteps({ modules: [{ tables: 0 }], workflows: [], forms: [], runs: [] }).module, false);
    const done = firstSteps({ modules: [{ tables: 1 }], workflows: [1], forms: [1], runs: [1] });
    assert.equal(showsFirstSteps(none, false), true);
    assert.equal(showsFirstSteps(done, false), false);
    assert.equal(showsFirstSteps(none, true), false);
    assert.equal(showsFirstSteps({ ...done, run: false }, false), true); // three of four is not done
    assert.equal(showsFirstSteps({ ...done, module: false }, false), true);
  });

  test("capped counts", () => {
    assert.equal(cappedCount(7, false), "7");
    assert.equal(cappedCount(50, true), "50+");
  });

  test("an audit code reads as words", () => {
    assert.equal(readableCode("workflow.version_publish"), "Workflow version publish");
    assert.equal(readableCode("role"), "Role");
  });

  test("a recent change says the thing once: a short phrase, the name kept apart", () => {
    assert.equal(recentPhrase("rule.create", "rule"), "Created rule");
    assert.equal(recentPhrase("invitation.accept", "invitation"), "Accepted invitation");
    assert.equal(recentPhrase("payment_connector.deleted", "connector"), "Deleted connector (payment)");
    assert.equal(recentPhrase("workflow.rolled_back", "workflow_version"), "Rolled back workflow version");
    assert.equal(recentPhrase("column.change_type", "column"), "Changed column type");
    assert.equal(recentPhrase("access.table", "table_access"), "Changed table access"); // no verb in the action
    assert.equal(recentPhrase("column.index_failed", "column"), "Failed to index column");
  });

  // every (action, target type) the server writes: each reads as one plain sentence start
  const REAL: [string, string][] = [
    ["access.column", "column_access"],
    ["access.mask_lifted", "column_access"],
    ["access.mask_removed", "column_access"],
    ["access.module", "module_access"],
    ["access.state_lock", "state_column_locks"],
    ["access.table", "table_access"],
    ["access.transition", "transition"],
    ["access.workflow", "workflow_access"],
    ["api_key.revoke", "api_key"],
    ["api_key.signing_rotate", "api_key"],
    ["attribute.delete", "attribute"],
    ["attribute.upsert", "attribute"],
    ["birthday.waiver", "ledger_entry"],
    ["birthday_rule.update", "table"],
    ["column.add", "column"],
    ["column.delete", "column"],
    ["column.index_failed", "column"],
    ["column.mask_set", "column"],
    ["column.rename", "column"],
    ["column.reorder", "table"],
    ["column.set_calc", "column"],
    ["column.set_options", "column"],
    ["column.sync_status_options", "column"],
    ["column.update", "column"],
    ["config.apply", "workspace"],
    ["config.function.archived", "function"],
    ["config.plan.approve", "workspace"],
    ["config.policy.update", "workspace"],
    ["config.rule.published", "rule"],
    ["config.secret.set", "secret"],
    ["config.unlock", "workspace"],
    ["config.watch", "workspace"],
    ["connector.created", "connector"],
    ["connector.deleted", "connector"],
    ["connector.secret_cleared", "connector"],
    ["connector.secret_set", "connector"],
    ["connector.updated", "connector"],
    ["connector_operation.created", "connector_operation"],
    ["data.unmask", "row"],
    ["data.unmask_denied", "row"],
    ["denied.run.hand_fire", "run"],
    ["email_settings.cleared", "email_settings"],
    ["function.delete", "function"],
    ["function.update", "function"],
    ["inflow_connection.updated", "inflow_connection"],
    ["inflow_run.approved", "inflow_run"],
    ["inflow_secret.set", "inflow_connection"],
    ["inflow_sync.webhook_secret_rotated", "inflow_sync"],
    ["invitation.resend", "invitation"],
    ["invitation.revoke", "invitation"],
    ["ledger.account.create", "ledger_account"],
    ["ledger.account.ensure", "ledger_account"],
    ["ledger.bucket.create", "ledger_bucket"],
    ["ledger.bucket.update", "ledger_bucket"],
    ["ledger.manual.approve", "ledger_manual_request"],
    ["ledger.manual.cancel", "ledger_manual_request"],
    ["ledger.manual.reject", "ledger_manual_request"],
    ["ledger.manual.request", "ledger_manual_request"],
    ["ledger.settings", "ledger_settings"],
    ["member.attributes_bulk", "workspace"],
    ["member.attributes_denied", "invitation"],
    ["member.attributes_denied", "member"],
    ["member.join", "member"],
    ["member.password_reset_link", "member"],
    ["member.remove", "member"],
    ["member.update", "member"],
    ["migration.batch.close", "migration_batch"],
    ["migration.batch.history", "migration_batch"],
    ["migration.batch.ledger", "migration_batch"],
    ["migration.batch.open", "migration_batch"],
    ["migration.batch.rows", "migration_batch"],
    ["migration.batch.runs", "migration_batch"],
    ["migration.timers.restart", "workflow_run"],
    ["migration.window.close", "migration_window"],
    ["migration.window.expire", "migration_window"],
    ["migration.window.open", "migration_window"],
    ["module.create", "module"],
    ["module.delete", "module"],
    ["module.reorder", "module"],
    ["module.update", "module"],
    ["notification_channel.test_sent", "notification_channel"],
    ["notification_preferences.updated", "workspace"],
    ["notification_template.created", "notification_template"],
    ["notification_template.deleted", "notification_template"],
    ["notification_template.draft_saved", "notification_template"],
    ["notification_user_preferences.updated", "user"],
    ["payment.ledger_backfill", "payment_request"],
    ["payment.refund_settled", "payment_request"],
    ["payment_binding.set", "payment_binding"],
    ["payment_connector.deleted", "connector"],
    ["payment_connector.installed", "connector"],
    ["payment_connector.ledger_set", "connector"],
    ["payment_connector.operations_seeded", "connector"],
    ["payment_connector.webhook_secret_rotated", "connector"],
    ["payment_terminal.deleted", "payment_terminal"],
    ["payment_terminal.imported", "payment_terminal"],
    ["payment_terminal.linked", "payment_terminal"],
    ["platform.workspace.quotas", "workspace"],
    ["report.access", "report"],
    ["report.broken", "report"],
    ["report.build", "report"],
    ["report.create", "report"],
    ["report.definition_changed_overridden", "report"],
    ["report.delete", "report"],
    ["report.read_overridden", "report"],
    ["report.refresh_failed", "report"],
    ["report.schedule", "report"],
    ["report.update", "report"],
    ["role.delete", "role"],
    ["role.unmask_data_granted", "role"],
    ["role.unmask_data_revoked", "role"],
    ["role.upsert", "role"],
    ["rule.archived", "rule"],
    ["table.archive", "table"],
    ["table.create", "table"],
    ["table.purge", "table"],
    ["table.update", "table"],
    ["table_key.delete", "table"],
    ["table_key.set", "table"],
    ["vendor_connector.deleted", "connector"],
    ["vendor_connector.installed", "connector"],
    ["workflow.exported", "workflow_version"],
    ["workflow.hub_scope_bypass", "workflow_version"],
    ["workflow.hub_scope_changed", "workflow_version"],
    ["workflow.ledger_post", "table_workflow"],
    ["workflow.ledger_post", "workflow_version"],
    ["workflow.read_as", "table_workflow"],
    ["workflow.rolled_back", "workflow_version"],
    ["workflow.run_variables_updated", "workflow_version"],
    ["workflow.sample.deleted", "workflow"],
    ["workflow.sample.run", "workflow"],
    ["workflow.sample.saved", "workflow"],
    ["workflow.sample.updated", "workflow"],
    ["workflow_template.created", "workflow_template"],
    ["workflow_template.deleted", "workflow_template"],
    ["workflow_template.used", "workflow_template"],
    ["workspace.branding_host_released", "workspace"],
    ["workspace.branding_host_unverified", "workspace"],
    ["workspace.branding_host_verified", "workspace"],
    ["workspace.k_min_floor.changed", "workspace"],
    ["workspace.mfa_policy_changed", "workspace"],
    ["workspace.update", "workspace"],
  ];
  /** What is wrong with how an audit code reads in Recent changes, or null: one past-tense verb first, no word twice, no half-said "Changed x (long qualifier)". */
  const wrong = (action: string, target: string): string | null => {
    const phrase = recentPhrase(action, target);
    if (!/^[A-Z]/.test(phrase)) return `${action} on ${target} is not capitalised: ${phrase}`;
    if (!/^(failed|marked|rolled|set|sent|read|ran|overrode|reset|resent|saved|built|found)$|ed$/.test(phrase.split(" ")[0]!.toLowerCase())) return `${action} on ${target} does not start with a past-tense verb: ${phrase}`;
    const seen = new Set<string>();
    for (const x of phrase.toLowerCase().replace(/[()]/g, "").split(/\s+/).map((w) => w.replace(/s$/, ""))) {
      if (x === "to" || x === "of") continue;
      if (seen.has(x)) return `${action} on ${target} repeats "${x}": ${phrase}`;
      seen.add(x);
    }
    if (/^Changed .*\(/.test(phrase)) return `${action} on ${target} is half said: ${phrase}`;
    if (/\(([^)]*\s){2,}[^)]*\)/.test(phrase)) return `${action} on ${target} has a long bracket: ${phrase}`;
    return null;
  };

  test("the 144 real audit pairs: a past-tense verb first, no word twice", () => {
    for (const [action, target] of REAL) assert.equal(wrong(action, target), null);
  });

  // A new audit code in apps/server must read well here too: the pairs are read from the server source, so a code added there that the phrase rule only half says fails this test.
  test("every (action, targetType) the server writes to the audit log reads as one plain sentence", () => {
    const root = fileURLToPath(new URL("../../../../server/src", import.meta.url));
    const pairs = new Set<string>();
    const walk = (dir: string) => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, f.name);
        if (f.isDirectory()) walk(path);
        else if (/\.ts$/.test(f.name) && !/\.(test|spec)\./.test(f.name)) {
          for (const m of readFileSync(path, "utf8").matchAll(/action:\s*['"`]([a-z0-9_.]{4,})['"`]\s*,\s*targetType:\s*['"`]([a-z0-9_]{3,})['"`]/g)) pairs.add(`${m[1]} ${m[2]}`);
        }
      }
    };
    walk(root);
    assert.ok(pairs.size > 150, `the server's audit pairs were found (${pairs.size})`);
    const problems = [...pairs].sort().map((k) => wrong(...(k.split(" ") as [string, string]))).filter(Boolean);
    assert.deepEqual(problems, []);
  });

  test("tiles count what the list shows by default: archived ones are left out", () => {
    assert.deepEqual(liveOnly([{ archivedAt: null }, { archivedAt: "2026-11-01T00:00:00Z" }, { archivedAt: undefined }]).length, 2);
    assert.deepEqual(liveOnly([{}]).length, 1); // a list without the field is all live
  });

  test("a recent change: what, who, and where it leads", () => {
    const base = { id: "a1", action: "workflow.version_publish", targetType: "workflow", targetId: "w1", actorId: "u-1234567890" };
    const names = new Map([["u-1234567890", "Mohan R"]]);
    const all = { pages: new Set(["workflows", "rules"]), workflowIds: new Set(["w1", "w7"]) };
    const auditOnly = { pages: new Set(["workflows"]), workflowIds: new Set<string>() }; // may open the Workflows page, but is granted no workflow
    assert.deepEqual(recentRow(base, names, all), { what: "Published workflow (version)", on: "", who: "Mohan R", href: "workflows/w1" });
    assert.equal(recentRow({ ...base, actorId: "u-other-9999" }, names).who, "A member"); // not a listed member: never an id fragment, never invented
    assert.equal(recentRow({ ...base, actorId: null }, names).who, "System");
    assert.equal(recentRow({ ...base, actorId: "u-1234567890" }, new Map()).who, "A member"); // no right to list members
    assert.equal(recentRow({ ...base, targetType: "rule", targetId: "r9" }, names, all).href, "rules/r9");
    assert.equal(recentRow({ ...base, targetType: "workflow_version", targetId: "v1", data: { workflowId: "w7" } }, names, all).href, "workflows/w7");
    assert.deepEqual(recentRow({ ...base, targetType: "rule", targetId: "r9", data: { key: "limit_check", kind: "validation" } }, names, all).on, "limit_check"); // the thing's own name from the entry's data
    assert.equal(recentRow({ ...base, data: { name: "Invoice flow", key: "k" } }, names, all).on, "Invoice flow");
    // an audit-only viewer: no right to open the page (or the workflow) -> the audit log, for every target type that has a page of its own
    assert.equal(recentRow({ ...base, targetType: "rule", targetId: "r9" }, names, auditOnly).href, "settings/audit");
    assert.equal(recentRow(base, names, auditOnly).href, "settings/audit");
    assert.equal(recentRow({ ...base, targetType: "workflow_version", targetId: "v1", data: { workflowId: "w7" } }, names, auditOnly).href, "settings/audit");
    assert.equal(recentRow(base, names).href, "settings/audit"); // nothing known about the viewer: the audit log
    assert.equal(recentRow({ ...base, targetType: "role", targetId: "x" }, names, all).href, "settings/audit"); // no page of its own: the audit log
    assert.equal(recentRow({ ...base, targetId: null }, names, all).href, "settings/audit");
  });
});
