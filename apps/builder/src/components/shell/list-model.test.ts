import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { WorkflowSummaryDTO } from "@wb/types";
import { countLabel, filterWorkflows, widestCountLabel, reportStatusTone, STATUS_LABEL, STATUS_TONE, versionStatus, workflowStatuses } from "./list-model.ts";

const w = (name: string, pub: string | null, draft: string | null, extra: Partial<WorkflowSummaryDTO> = {}) =>
  ({ id: name, key: name.toLowerCase().replace(/ /g, "_"), name, description: null, publishedVersionId: pub, draftVersionId: draft, tableId: null, statusColumnId: null, statusColumnLabel: null, archivedAt: null, ...extra }) as WorkflowSummaryDTO;
const rows = [w("Work order", "v1", "v2"), w("Inspection", "v3", null), w("Lead follow-up", null, null, { description: "Standalone reminder" })];

describe("[builder-ui] the shared list's rules", () => {
  test("statuses: published and draft can both hold; neither means unpublished", () => {
    assert.deepEqual(workflowStatuses(rows[0]!), ["published", "draft"]);
    assert.deepEqual(workflowStatuses(rows[1]!), ["published"]);
    assert.deepEqual(workflowStatuses(rows[2]!), ["unpublished"]);
  });

  test("no search and Any returns the same rows in the same order", () => {
    assert.deepEqual(filterWorkflows(rows, "", "any"), rows);
    assert.deepEqual(filterWorkflows(rows, "   ", "any"), rows);
  });

  test("search covers name, key and description; status narrows", () => {
    assert.deepEqual(filterWorkflows(rows, "ORDER", "any").map((r) => r.name), ["Work order"]);
    assert.deepEqual(filterWorkflows(rows, "lead_follow", "any").map((r) => r.name), ["Lead follow-up"]);
    assert.deepEqual(filterWorkflows(rows, "reminder", "any").map((r) => r.name), ["Lead follow-up"]);
    assert.deepEqual(filterWorkflows(rows, "", "draft").map((r) => r.name), ["Work order"]);
    assert.deepEqual(filterWorkflows(rows, "", "published").map((r) => r.name), ["Work order", "Inspection"]);
    assert.deepEqual(filterWorkflows(rows, "", "unpublished").map((r) => r.name), ["Lead follow-up"]);
  });

  test("the count names what is shown", () => {
    assert.equal(countLabel(3, 3, "workflow", "workflows"), "3 workflows");
    assert.equal(countLabel(1, 1, "workflow", "workflows"), "1 workflow");
    assert.equal(countLabel(2, 9, "workflow", "workflows"), "2 of 9 workflows");
    assert.equal(countLabel(0, 0, "form", "forms"), "0 forms");
  });

  test("one status look: published success, draft warning, not published and archived neutral", () => {
    assert.deepEqual(STATUS_LABEL, { published: "Published", draft: "Draft", unpublished: "Not published", archived: "Archived" });
    assert.deepEqual(STATUS_TONE, { published: "success", draft: "warning", unpublished: "neutral", archived: "neutral" });
        assert.equal(versionStatus({ archivedAt: "2026-01-01", publishedVersionId: "v1" }), "archived");
    assert.equal(versionStatus({ archivedAt: null, publishedVersionId: "v1" }), "published");
    assert.equal(versionStatus({ archivedAt: null, publishedVersionId: null }), "unpublished");
  });

  test("a report's status is success when ready, danger when broken or failed, else neutral", () => {
    assert.equal(reportStatusTone("ready"), "success");
    assert.equal(reportStatusTone("broken"), "danger");
    assert.equal(reportStatusTone("failed"), "danger");
    assert.equal(reportStatusTone("refreshing"), "neutral");
    assert.equal(reportStatusTone("draft"), "warning", "a draft report reads like a draft workflow, form and rule");
  });

  test("widestCountLabel is the 'N of N noun' form for the same total", () => {
    assert.equal(widestCountLabel("2 reports"), "2 of 2 reports");
    assert.equal(widestCountLabel("0 of 2 reports"), "2 of 2 reports");
    assert.equal(widestCountLabel("12,800 rows"), "12,800 of 12,800 rows");
    assert.equal(widestCountLabel("1 report"), "1 of 1 reports"); // a search to zero reads "0 of 1 reports": plural
    assert.equal(widestCountLabel(""), null);
    assert.equal(widestCountLabel("Loading"), null);
  });
});
