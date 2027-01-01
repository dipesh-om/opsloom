import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { auditExportParams, auditExportRequest, auditRangeError, auditRangeEnd, defaultAuditRange, toLocalInput } from "./audit-export.ts";

describe("[platform-admin] audit export dialog logic", () => {
  test("the default range is the last 24 hours in local time", () => {
    const now = new Date(2026, 9, 13, 9, 5);
    assert.deepEqual(defaultAuditRange(now), { from: "2026-10-12T09:05", to: "2026-10-13T09:05" });
    assert.equal(toLocalInput(new Date(2026, 0, 2, 3, 4)), "2026-01-02T03:04");
  });

  test("an end the user did not touch is the next minute at export time, so a row written while the dialog was open is inside", () => {
    const opened = new Date(2026, 9, 13, 9, 5, 0);
    const range = defaultAuditRange(opened);
    const exportedAt = new Date(2026, 9, 13, 9, 5, 40); // the previous export wrote its audit row at 09:05:12
    const sent = auditExportRequest({}, range, false, "csv", exportedAt);
    const rowWrittenAt = new Date(2026, 9, 13, 9, 5, 12).getTime();
    assert.ok(new Date(sent.to!).getTime() > rowWrittenAt);
    assert.equal(auditExportParams({}, defaultAuditRange(opened), "csv").to! > new Date(rowWrittenAt).toISOString(), false, "the frozen default ended before that row");
  });

  test("an end the user chose is sent as chosen", () => {
    const range = { from: "2026-10-12T09:05", to: "2026-10-13T08:00" };
    assert.equal(auditRangeEnd(range, true, new Date(2026, 9, 13, 9, 5, 40)).getTime(), new Date(range.to).getTime());
    assert.equal(auditExportRequest({}, range, true, "csv", new Date(2026, 9, 13, 9, 5, 40)).to, new Date(range.to).toISOString());
  });

  // the repeated hour of a DST fall-back: the local string "01:31" names two instants and Date parses it as the first
  for (const [zone, now, next] of [
    ["America/New_York", "2026-11-01T06:30:10Z", "2026-11-01T06:31:00.000Z"], // 01:30 EST, the second 1 o'clock
    ["Europe/London", "2026-10-25T01:30:10Z", "2026-10-25T01:31:00.000Z"], // 01:30 GMT, the second 1 o'clock
  ] as const) {
    test(`an untouched end is the real next minute as an instant, also in the repeated hour (${zone})`, () => {
      const was = process.env.TZ;
      process.env.TZ = zone;
      try {
        const at = new Date(now);
        assert.equal(auditRangeEnd({ to: toLocalInput(at) }, false, at).toISOString(), next);
        const sent = auditExportRequest({}, defaultAuditRange(at), false, "csv", at);
        assert.equal(sent.to, next);
        assert.ok(sent.to!.endsWith("Z"));
      } finally {
        if (was === undefined) delete process.env.TZ;
        else process.env.TZ = was;
      }
    });
  }

  test("the dialog starts with the end untouched, only the To field marks it edited, and From is checked against the resolved end", () => {
    const src = readFileSync(new URL("./audit-export-dialog.tsx", import.meta.url), "utf8");
    assert.match(src, /auditExportRequest\(filters, range, toEdited, format\)/);
    assert.match(src, /\[toEdited, setToEdited\] = React\.useState\(false\)/, "the flag starts false (true is the original frozen-end bug)");
    assert.match(src, /id="audit-export-to"[^\n]*onChange=\{\(e\) => \{ setToEdited\(true\); setRange\(\{ \.\.\.range, to: e\.target\.value \}\)/);
    assert.match(src, /id="audit-export-from"[^\n]*onChange=\{\(e\) => setRange\(\{ \.\.\.range, from: e\.target\.value \}\)\}/, "editing From leaves the end untouched");
    assert.equal(src.match(/setToEdited\(true\)/g)?.length, 1, "nothing else marks the end edited");
    assert.match(src, /auditRangeError\(range\.from, toEdited \? range\.to : toLocalInput\(auditRangeEnd\(range, false\)\)\)/);
    assert.match(src, /help=\{toEdited \? undefined : "Until now/);
    assert.doesNotMatch(src, /aria-describedby=\{toEdited/, "Field already links the help text");
  });

  test("a range needs both ends, valid and in order", () => {
    assert.match(auditRangeError("", "2026-10-13T09:00")!, /both/);
    assert.match(auditRangeError("2026-10-13T09:00", "")!, /both/);
    assert.match(auditRangeError("nope", "2026-10-13T09:00")!, /valid/);
    assert.match(auditRangeError("2026-10-14T09:00", "2026-10-13T09:00")!, /not be after/);
    assert.equal(auditRangeError("2026-10-13T09:00", "2026-10-13T09:00"), null);
  });

  test("the request carries the filters (blanks dropped), the range as ISO instants and the format", () => {
    const range = { from: "2026-10-12T09:05", to: "2026-10-13T09:05" };
    const p = auditExportParams({ action: " platform.workspace. ", actor: "", workspace: undefined }, range, "jsonl");
    assert.deepEqual(p, { action: "platform.workspace.", from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString(), format: "jsonl" });
    assert.match(p.from, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });
});
