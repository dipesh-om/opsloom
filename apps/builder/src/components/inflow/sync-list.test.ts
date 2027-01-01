import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InflowRunStatus, InflowSync } from "@wb/types";
import { inflowRunBadge, scheduleText, triggerLabel } from "./sync-list.ts";

const sync = (over: Partial<InflowSync>): InflowSync => ({
  id: "s",
  tableId: "t",
  connectionId: "c",
  name: "n",
  stream: "endpoint",
  params: {},
  filters: null,
  trigger: "manual",
  scheduleCron: null,
  mapping: [],
  upsertKeyColumnId: null,
  mode: "full",
  cursorField: null,
  cursorValue: null,
  onDelete: "keep",
  enabled: true,
  webhookUrl: null,
  ...over,
});

describe("[builder-ui] sync list", () => {
  test("every run status has a badge label and tone", () => {
    const all: InflowRunStatus[] = ["queued", "running", "paused", "succeeded", "partial", "failed", "cancelled"];
    for (const s of all) {
      const b = inflowRunBadge(s);
      assert.ok(b.label.length > 0 && b.tone.length > 0, s);
    }
    assert.equal(inflowRunBadge("failed").tone, "danger");
    assert.equal(inflowRunBadge("succeeded").tone, "success");
    assert.equal(inflowRunBadge("partial").tone, "warning");
  });
  test("trigger labels", () => {
    assert.deepEqual((["schedule", "webhook", "manual"] as const).map(triggerLabel), ["Schedule", "Webhook", "Manual"]);
  });
  test("scheduleText: presets by name, custom crons as typed, other triggers a dash", () => {
    assert.equal(scheduleText(sync({ trigger: "schedule", scheduleCron: "*/15 * * * *" })), "Every 15 minutes");
    assert.equal(scheduleText(sync({ trigger: "schedule", scheduleCron: "7 3 * * *" })), "7 3 * * *");
    assert.equal(scheduleText(sync({ trigger: "manual" })), "-");
    assert.equal(scheduleText(sync({ trigger: "webhook" })), "-");
    assert.equal(scheduleText(sync({ trigger: "schedule", scheduleCron: null })), "-");
  });
});
