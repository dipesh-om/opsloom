import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { qk } from "./query-keys.ts";

describe("[builder-ui] query keys", () => {
  test("every key starts with its entity name", () => {
    const cases: [readonly unknown[], string][] = [
      [qk.modules("w"), "modules"],
      [qk.table("t"), "table"],
      [qk.tableAccess("t"), "tableAccess"],
      [qk.tableAccessAll(), "tableAccess"],
      [qk.moduleAccess("m"), "moduleAccess"],
      [qk.explain("t", "role:a"), "explain"],
      [qk.workflows("w"), "workflows"],
      [qk.templates("w"), "workflow-templates"],
      [qk.workflow("wf"), "workflow"],
      [qk.graph("v"), "graph"],
      [qk.workflowAccess("wf"), "workflowAccess"],
      [qk.invokers("wf"), "invokers"],
      [qk.eventTypes("w"), "eventTypes"],
      [qk.forms("w"), "forms"],
      [qk.form("f"), "form"],
      [qk.formVersion("v"), "formVersion"],
      [qk.functionDetail("f"), "functionDetail"],
      [qk.functionTypes("v", "r"), "functionTypes"],
      [qk.functions("w"), "functions"],
      [qk.rules("w"), "rules"],
      [qk.rulesAll("w"), "rules"],
      [qk.reports("w"), "reports"],
      [qk.reportsAll("w"), "reports"],
      [qk.report("r"), "report"],
      [qk.reportAccess("r"), "reportAccess"],
      [qk.reportRefreshes("r"), "reportRefreshes"],
      [qk.reportSql("r"), "reportSql"],
      [qk.rule("w", "r"), "rule"],
      [qk.ruleUsages("w", "r"), "ruleUsages"],
      [qk.ruleDiff("w", "r", "1", "draft"), "ruleDiff"],
      [qk.tableRules("t"), "tableRules"],
      [qk.compareList("w", "t"), "compareList"],
      [qk.compareReport("w", "c"), "compareReport"],
      [qk.connectors("w"), "connectors"],
      [qk.paymentConnectors("w"), "payment-connectors"],
      [qk.paymentEvents("w", "c"), "payment-connectors"],
      [qk.notificationTemplates("w"), "notification-templates"],
      [qk.notificationTemplate("w", "t"), "notification-templates"],
      [qk.notificationDeliveries("w", {}), "notification-deliveries"],
      [qk.notificationPreferences("w"), "notification-preferences"],
      [qk.accessOverview("w"), "access-overview"],
      [qk.notificationChannels("w"), "notification-channels"],
      [qk.emailSettings("w"), "email-settings"],
      [qk.notificationDelivery("w", "d"), "notification-deliveries"],
      [qk.operations("c"), "operations"],
      [qk.connector("c"), "connector"],
      [qk.connectorCalls("c"), "connectorCalls"],
      [qk.connections("w"), "connections"],
      [qk.syncs("t"), "syncs"],
      [qk.inflowConnectorTypes(), "inflowConnectorTypes"],
      [qk.syncLastRun("s"), "syncLastRun"],
      [qk.runs("w", {}), "runs"],
      [qk.workspace("w"), "workspace"],
      [qk.invitations("w"), "invitations"],
      [qk.mfaPolicy("w"), "mfa-policy"],
      [qk.apiKeys("w"), "api-keys"],
      [qk.quotas("w"), "quotas"],
      [qk.attributes("w"), "attributes"],
      [qk.sourceRows("t", "name"), "sourceRows"],
      [qk.permissions(), "permissions"],
      [qk.audit("w", {}), "audit"],
      [qk.auditAll("w"), "audit"],
      [qk.row("t", "r"), "row"],
      [qk.run("r"), "run"],
      [qk.runDetails(), "run"],
      [qk.runsAll("w"), "runs"],
      [qk.runsSla("w", { workflow: "wf" }), "runs"],
      [qk.events("w", {}), "events"],
      [qk.eventsAll("w"), "events"],
      [qk.jobs("w", {}), "jobs"],
      [qk.jobsAll("w"), "jobs"],
      [qk.syncRuns("s", 20), "syncRuns"],
      [qk.syncRunsAll(), "syncRuns"],
      [qk.syncLastRunAll(), "syncLastRun"],
      [qk.inflowRun("r"), "inflowRun"],
      [qk.inflowRunDetails(), "inflowRun"],
    ];
    for (const [key, name] of cases) assert.equal(key[0], name);
    assert.equal(cases.length, Object.keys(qk).length, "every factory is covered");
  });

  test("keys carry their arguments", () => {
    assert.deepEqual(qk.modules("w1"), ["modules", "w1"]);
    assert.deepEqual(qk.table("t1"), ["table", "t1"]);
    assert.deepEqual(qk.operations("c1"), ["operations", "c1"]);
    assert.deepEqual(qk.eventTypes("w1"), ["eventTypes", "w1"]);
    assert.deepEqual(qk.row("t1", "r1"), ["row", "t1", "r1"]);
    assert.deepEqual(qk.workflowAccess("wf1"), ["workflowAccess", "wf1"]);
    assert.deepEqual(qk.invokers("wf1"), ["invokers", "wf1"]);
    assert.deepEqual(qk.runs("w1", { status: "running" }), ["runs", "w1", { status: "running" }]);
    assert.deepEqual(qk.inflowConnectorTypes(), ["inflowConnectorTypes"]);
    assert.deepEqual(qk.syncLastRun("s1"), ["syncLastRun", "s1"]);
    assert.notDeepEqual(qk.syncLastRun("s1"), qk.syncLastRun("s2"));
    assert.notDeepEqual(qk.syncs("t1"), qk.syncs("t2"));
  });

  test("a scope key is a prefix of its filtered keys (invalidate by prefix)", () => {
    const starts = (key: readonly unknown[], prefix: readonly unknown[]) => prefix.every((p, i) => key[i] === p);
    assert.ok(starts(qk.runs("w", { status: "failed" }), qk.runsAll("w")));
    assert.ok(starts(qk.runsSla("w", { workflow: "wf" }), qk.runsAll("w")), "run events refresh the SLA page too");
    assert.notDeepEqual(qk.runsSla("w", { workflow: "wf" }), qk.runs("w", { workflow: "wf" }), "the SLA list is not the runs list");
    assert.ok(starts(qk.events("w", { run: "r" }), qk.eventsAll("w")));
    assert.ok(starts(qk.jobs("w", { status: "dead" }), qk.jobsAll("w")));
    assert.ok(starts(qk.run("r1"), qk.runDetails()));
    assert.ok(!starts(qk.runs("other", {}), qk.runsAll("w")));
    assert.ok(starts(qk.syncRuns("s1", 20), qk.syncRunsAll()));
    assert.ok(starts(qk.syncLastRun("s1"), qk.syncLastRunAll()));
    assert.ok(starts(qk.inflowRun("r1"), qk.inflowRunDetails()));
  });

  test("inflow run keys are keyed by sync, limit and run: a slower answer for another key never lands in this one", () => {
    assert.deepEqual(qk.syncRuns("s1", 20), ["syncRuns", "s1", 20]);
    assert.notDeepEqual(qk.syncRuns("s1", 20), qk.syncRuns("s1", 40));
    assert.notDeepEqual(qk.syncRuns("s1", 20), qk.syncRuns("s2", 20));
    assert.deepEqual(qk.inflowRun("r1"), ["inflowRun", "r1"]);
    assert.notDeepEqual(qk.inflowRun("r1"), qk.run("r1"), "inflow runs are not workflow runs");
  });

  test("ledger queries are part of the key: a filter change is a different cache entry", () => {
    assert.notDeepEqual(qk.jobs("w", { status: "dead" }), qk.jobs("w", { status: "failed" }));
    assert.notDeepEqual(qk.events("w", { run: "a" }), qk.events("w", { run: "b" }));
    assert.deepEqual(qk.jobs("w", { status: "dead" }), qk.jobs("w", { status: "dead" }));
    assert.deepEqual(qk.run("r1"), ["run", "r1"]);
  });

  test("different run queries give different keys; the same query gives equal keys", () => {
    assert.notDeepEqual(qk.runs("w", { status: "running" }), qk.runs("w", { status: "failed" }));
    assert.deepEqual(qk.runs("w", { status: "running" }), qk.runs("w", { status: "running" }));
    assert.notDeepEqual(qk.modules("a"), qk.modules("b"));
  });

  test("function declarations are keyed by version and by the revision of schemas and bindings", () => {
    assert.deepEqual(qk.functionTypes("v1", "a"), ["functionTypes", "v1", "a"]);
    assert.notDeepEqual(qk.functionTypes("v1", "a"), qk.functionTypes("v1", "b"));
    assert.notDeepEqual(qk.functionTypes("v1", "a"), qk.functionTypes("v2", "a"));
  });
});
