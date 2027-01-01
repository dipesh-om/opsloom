import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { describeCron, isValidCron, SCHEDULE_PRESETS } from "./schedule.ts";

describe("[builder-ui] cron schedule", () => {
  test("accepts five-field expressions: stars, numbers, ranges, lists and steps", () => {
    for (const c of ["* * * * *", "0 9 * * 1-5", "*/15 * * * *", "0 0 1,15 * *", "5-30/5 8-18 * * *", "0 0 * * 0", "0 0 * * 7", "59 23 31 12 6", "0,30 * * * *"]) {
      assert.equal(isValidCron(c), true, c);
    }
  });
  test("accepts month and weekday names, alone, in ranges and in lists (any case)", () => {
    for (const c of ["0 9 * jan-mar *", "0 9 * * MON-FRI", "0 9 * * sat,sun", "0 9 1 Dec *", "0 9 * JAN,JUN,DEC mon"]) assert.equal(isValidCron(c), true, c);
  });
  test("rejects out-of-range values", () => {
    for (const c of ["61 * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 0 *", "* * * 13 *", "* * * * 8", "-1 * * * *"]) assert.equal(isValidCron(c), false, c);
  });
  test("rejects the wrong number of fields and blanks", () => {
    for (const c of ["", "   ", "* * * *", "* * * * * *", "@daily", "@hourly"]) assert.equal(isValidCron(c), false, c);
  });
  test("rejects malformed ranges, lists and steps", () => {
    for (const c of ["5-1 * * * *", "*/0 * * * *", "*/ * * * *", "1,,2 * * * *", "1- * * * *", "a * * * *", "* * * foo *", "* * * * mon-xyz", "*/2/3 * * * *", "1.5 * * * *", "? * * * *", "L * * * *", "*/61 * * * *"]) assert.equal(isValidCron(c), false, c);
  });
  test("surrounding and repeated whitespace is fine", () => {
    assert.equal(isValidCron("  0   9  * *   1-5 "), true);
  });
  test("a step may be as large as the field's range: */24 for hours and */60 for minutes are valid, one more is not", () => {
    // pg_cron follows Vixie cron: a step beyond the range is not an error (only 0 is), it yields the first value.
    for (const c of ["0 */24 * * *", "*/60 * * * *", "0 0 */31 * *", "0 0 * */12 *", "0 0 * * */7"]) assert.equal(isValidCron(c), true, c);
    for (const c of ["0 */25 * * *", "*/61 * * * *", "0 0 */32 * *", "0 0 * */13 *", "0 0 * * */9"]) assert.equal(isValidCron(c), false, c);
  });
});

describe("[builder-ui] schedule presets", () => {
  test("preset crons, in order", () =>
    assert.deepEqual(
      SCHEDULE_PRESETS.map((p) => p.cron),
      ["*/5 * * * *", "*/15 * * * *", "0 * * * *", "0 2 * * *", "0 9 * * 1-5"],
    ));
  test("preset labels", () =>
    assert.deepEqual(
      SCHEDULE_PRESETS.map((p) => p.label),
      ["Every 5 minutes", "Every 15 minutes", "Hourly", "Daily at 02:00", "Weekdays at 09:00"],
    ));
  test("every preset is a valid cron", () => {
    for (const p of SCHEDULE_PRESETS) assert.equal(isValidCron(p.cron), true, p.cron);
  });
  test("validates crons", () => {
    assert.ok(isValidCron("*/15 * * * *"));
    assert.ok(!isValidCron("61 * * * *"));
    assert.ok(!isValidCron("* * *"));
  });
  test("describes presets and custom crons", () => {
    assert.equal(describeCron("*/15 * * * *"), "Every 15 minutes");
    assert.equal(describeCron("7 3 * * *"), "7 3 * * *");
  });
  test("describeCron ignores stray spaces, as the server stores the cron trimmed and single-spaced", () => {
    assert.equal(describeCron("  */15   *  * * * "), "Every 15 minutes");
    assert.equal(describeCron("7  3 * * *"), "7 3 * * *");
  });
});
