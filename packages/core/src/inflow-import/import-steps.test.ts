import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canCancelUpload, canCheck, canImport, canPick, canRetry, initialUpload, uploadStep, type UploadEvent, type UploadState } from "./import-steps.ts";

const file = { name: "vendors.csv", size: 2048 };
const run = (events: UploadEvent[], from: UploadState = initialUpload): UploadState => events.reduce(uploadStep, from);

describe("[inflow] csv import state machine", () => {
  test("starts idle; only picking a file is possible", () => {
    assert.equal(initialUpload.kind, "idle");
    assert.equal(canPick(initialUpload), true);
    assert.equal(canImport(initialUpload), false);
  });

  test("pick → upload-url asked → uploading → uploaded → checking → checked → importing → imported", () => {
    let s = run([{ type: "pick", file }]);
    assert.equal(s.kind, "picked");
    s = uploadStep(s, { type: "start", ticket: 1 });
    assert.deepEqual([s.kind, (s as { stage?: string }).stage], ["uploading", "signing"]);
    s = uploadStep(s, { type: "signed", ticket: 1 });
    assert.deepEqual([s.kind, (s as { stage?: string }).stage], ["uploading", "sending"]);
    s = uploadStep(s, { type: "uploaded", ticket: 1, path: "ws/sync/x.csv" });
    assert.equal(s.kind, "uploaded");
    assert.equal(canCheck(s), true);
    assert.equal(canImport(s), false, "a file is checked (dry run) before it can be imported");
    assert.equal(uploadStep(s, { type: "import", ticket: 2 }).kind, "uploaded");
    s = uploadStep(s, { type: "check", ticket: 2 });
    assert.equal(s.kind, "checking");
    s = uploadStep(s, { type: "checked", ticket: 2, summary: "inserted 3" });
    assert.deepEqual(s, { kind: "checked", file, path: "ws/sync/x.csv", summary: "inserted 3" });
    assert.equal(canImport(s), true);
    s = uploadStep(s, { type: "import", ticket: 3 });
    assert.equal(s.kind, "importing");
    s = uploadStep(s, { type: "imported", ticket: 3, runId: "r1" });
    assert.deepEqual(s, { kind: "imported", file, runId: "r1" });
  });

  test("cancel during the upload returns to the picked file and drops a late answer", () => {
    let s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "signed", ticket: 1 }]);
    assert.equal(canCancelUpload(s), true);
    s = uploadStep(s, { type: "cancel" });
    assert.equal(s.kind, "picked");
    const late = uploadStep(s, { type: "uploaded", ticket: 1, path: "p" });
    assert.equal(late.kind, "picked", "a finished upload the person cancelled never turns into an import");
    assert.equal(uploadStep(s, { type: "failed", ticket: 1, stage: "upload", reason: "x" }).kind, "picked");
  });

  test("byte progress is kept while sending, clamped to the file size, and ignored for an old ticket or another state", () => {
    let s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "signed", ticket: 1 }]);
    assert.equal((s as { sent: number }).sent, 0);
    s = uploadStep(s, { type: "progress", ticket: 1, sent: 512 });
    assert.equal((s as { sent: number }).sent, 512);
    assert.equal((uploadStep(s, { type: "progress", ticket: 1, sent: 99999 }) as { sent: number }).sent, file.size);
    assert.equal((uploadStep(s, { type: "progress", ticket: 0, sent: 900 }) as { sent: number }).sent, 512, "an old ticket's progress is dropped");
    assert.equal(uploadStep(uploadStep(s, { type: "cancel" }), { type: "progress", ticket: 1, sent: 1 }).kind, "picked");
  });

  test("an answer with an old ticket is ignored after a retry started a newer attempt", () => {
    let s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "failed", ticket: 1, stage: "upload", reason: "network" }]);
    assert.equal(s.kind, "failed");
    assert.equal(canRetry(s), true);
    s = uploadStep(s, { type: "retry", ticket: 2 });
    assert.equal(uploadStep(s, { type: "uploaded", ticket: 1, path: "old" }).kind, "uploading");
    assert.equal(uploadStep(s, { type: "uploaded", ticket: 2, path: "new" }).kind, "uploaded");
  });

  test("an upload failure keeps the file so it can be retried; the reason is stored as given", () => {
    const s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "failed", ticket: 1, stage: "upload", reason: "The upload did not finish" }]);
    assert.deepEqual(s, { kind: "failed", file, stage: "upload", reason: "The upload did not finish", path: null });
  });

  test("an import refusal keeps the uploaded path, so retry imports again without uploading again", () => {
    let s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "uploaded", ticket: 1, path: "p" }, { type: "check", ticket: 2 }, { type: "checked", ticket: 2, summary: "s" }, { type: "import", ticket: 3 }, { type: "failed", ticket: 3, stage: "import", reason: "A sync is already running" }]);
    assert.deepEqual(s, { kind: "failed", file, stage: "import", reason: "A sync is already running", path: "p" });
    assert.equal(canRetry(s), true);
    s = uploadStep(s, { type: "retry", ticket: 3 });
    assert.equal(s.kind, "importing");
  });

  test("a refused check keeps the file and the uploaded path; retry checks again, and the file can be changed", () => {
    let s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "uploaded", ticket: 1, path: "p" }, { type: "check", ticket: 2 }, { type: "failed", ticket: 2, stage: "check", reason: "You need edit on every column this import fills" }]);
    assert.deepEqual(s, { kind: "failed", file, stage: "check", reason: "You need edit on every column this import fills", path: "p" });
    assert.equal(canPick(s), true);
    s = uploadStep(s, { type: "retry", ticket: 3 });
    assert.equal(s.kind, "checking");
    assert.equal(uploadStep(s, { type: "checked", ticket: 2, summary: "old" }).kind, "checking", "an old ticket's answer is dropped");
  });

  test("while a check runs the file cannot be swapped, and an answer for another ticket is dropped", () => {
    const s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "uploaded", ticket: 1, path: "p" }, { type: "check", ticket: 2 }]);
    assert.equal(canPick(s), false);
    assert.equal(uploadStep(s, { type: "pick", file: { name: "b.csv", size: 1 } }).kind, "checking");
    assert.equal(uploadStep(s, { type: "checked", ticket: 9, summary: "x" }).kind, "checking");
    assert.equal(uploadStep(s, { type: "failed", ticket: 9, stage: "check", reason: "x" }).kind, "checking");
  });

  test("retry after an upload failure signs a new upload", () => {
    const s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "failed", ticket: 1, stage: "upload", reason: "x" }, { type: "retry", ticket: 2 }]);
    assert.deepEqual([s.kind, (s as { stage?: string }).stage], ["uploading", "signing"]);
  });

  test("the picked file can be replaced or cleared before uploading, not while uploading", () => {
    let s = run([{ type: "pick", file }]);
    s = uploadStep(s, { type: "pick", file: { name: "b.csv", size: 1 } });
    assert.equal((s as { file: { name: string } }).file.name, "b.csv");
    const busy = run([{ type: "pick", file }, { type: "start", ticket: 1 }]);
    assert.equal(canPick(busy), false);
    assert.equal(uploadStep(busy, { type: "pick", file: { name: "c.csv", size: 1 } }).kind, "uploading");
    assert.equal(uploadStep(s, { type: "reset" }).kind, "idle");
  });

  test("after an import, a new file can be picked", () => {
    const s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "uploaded", ticket: 1, path: "p" }, { type: "check", ticket: 2 }, { type: "checked", ticket: 2, summary: "s" }, { type: "import", ticket: 3 }, { type: "imported", ticket: 3, runId: "r" }]);
    assert.equal(canPick(s), true);
    assert.equal(uploadStep(s, { type: "pick", file }).kind, "picked");
  });

  test("impossible transitions are ignored", () => {
    assert.equal(uploadStep(initialUpload, { type: "start", ticket: 1 }).kind, "idle");
    assert.equal(uploadStep(initialUpload, { type: "import", ticket: 1 }).kind, "idle");
    assert.equal(uploadStep(initialUpload, { type: "check", ticket: 1 }).kind, "idle");
    assert.equal(uploadStep(initialUpload, { type: "cancel" }).kind, "idle");
  });

  test("the uploaded path is not part of any state that is shown: only the post-upload states carry it", () => {
    const s = run([{ type: "pick", file }, { type: "start", ticket: 1 }, { type: "uploaded", ticket: 1, path: "p" }]);
    assert.equal((s as { path: string }).path, "p");
    assert.equal("signedUrl" in s || "token" in s, false, "the signed URL and token never enter the state");
  });
});
