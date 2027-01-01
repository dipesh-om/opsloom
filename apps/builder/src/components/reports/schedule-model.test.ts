import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkCron, describeCron, nextRuns, SCHEDULE_PRESETS } from "./schedule-model.ts";

describe("[builder-ui] report schedule", () => {
  test("a daily cron reads in IST with the UTC time", () => {
    assert.equal(describeCron("0 6 * * *"), "Every day at 06:00 IST (00:30 UTC)");
    assert.equal(describeCron("30 18 * * *"), "Every day at 18:30 IST (13:00 UTC)");
    assert.equal(describeCron("0 2 * * *"), "Every day at 02:00 IST (20:30 UTC)");
  });

  test("other shapes", () => {
    assert.equal(describeCron("*/15 * * * *"), "Every 15 minutes");
    assert.equal(describeCron("0 * * * *"), "Every hour, on the hour");
    assert.equal(describeCron("0 */4 * * *"), "Every 4 hours, on the hour");
    assert.equal(describeCron("0 8 * * 1-5"), "Every weekday at 08:00 IST (02:30 UTC)");
    assert.equal(describeCron("0 6 * * 1"), "Every Monday at 06:00 IST (00:30 UTC)");
    assert.equal(describeCron("0 3 * * 1"), "Every Monday at 03:00 IST (Sunday 21:30 UTC)");
    assert.equal(describeCron("0 6 1,15 * *"), "Custom schedule (IST)");
    assert.equal(describeCron(null), "Not scheduled");
  });

  test("the next three runs are in order, after now, on IST wall times", () => {
    // 2026-10-04 12:00 UTC = 17:30 IST
    const runs = nextRuns("0 6 * * *", new Date("2026-10-04T12:00:00Z"), 3);
    assert.deepEqual(runs.map((d) => d.toISOString()), ["2026-10-05T00:30:00.000Z", "2026-10-06T00:30:00.000Z", "2026-10-07T00:30:00.000Z"]);
  });

  test("a run exactly now is not 'next'", () => {
    const runs = nextRuns("0 6 * * *", new Date("2026-10-05T00:30:00Z"), 1);
    assert.equal(runs[0].toISOString(), "2026-10-06T00:30:00.000Z");
  });

  test("weekday and list fields", () => {
    // Sun 4 Oct 2026 (IST). Weekdays 08:00 IST: Mon 5, Tue 6, Wed 7
    const runs = nextRuns("0 8 * * 1-5", new Date("2026-10-04T12:00:00Z"), 3);
    assert.deepEqual(runs.map((d) => d.toISOString()), ["2026-10-05T02:30:00.000Z", "2026-10-06T02:30:00.000Z", "2026-10-07T02:30:00.000Z"]);
    const list = nextRuns("0 6 1,15 * *", new Date("2026-10-04T12:00:00Z"), 2);
    assert.deepEqual(list.map((d) => d.toISOString()), ["2026-10-15T00:30:00.000Z", "2026-11-01T00:30:00.000Z"]);
  });

  test("a schedule that never fires is refused", () => {
    assert.equal(checkCron("0 0 30 2 *").ok, false);
  });

  test("checkCron: five fields, valid ranges, at least 15 minutes apart", () => {
    assert.deepEqual(checkCron("0 6 * * *"), { ok: true });
    assert.equal(checkCron("*/15 * * * *").ok, true);
    assert.equal(checkCron("*/10 * * * *").ok, false);
    assert.equal(checkCron("* * * * *").ok, false);
    assert.equal(checkCron("0 6 * *").ok, false);
    assert.equal(checkCron("61 6 * * *").ok, false);
    assert.equal(checkCron("0 24 * * *").ok, false);
    assert.equal(checkCron("a b c d e").ok, false);
    const r = checkCron("*/5 * * * *");
    assert.equal(r.ok === false && /15 minutes/.test(r.error), true);
  });

  test("every preset is valid and 'Off' is no schedule", () => {
    for (const p of SCHEDULE_PRESETS) assert.equal(p.cron === null || checkCron(p.cron).ok, true, p.label);
    assert.equal(SCHEDULE_PRESETS.some((p) => p.cron === null), true);
  });
});
