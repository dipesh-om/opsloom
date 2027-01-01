import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ActivityItem } from "@wb/types";
import { PlatformHttpError } from "@wb/types";
import { activeMention, collabErrorMessage, collapseEdits, restrictActivityToColumns, createLatestSaver, mentionSegments, hashForTab, insertMention, mentionsIn, tabFromHash, validateUpload } from "./collab.ts";

const edit = (id: string, at: string, actorId: string | null, changes: { column: string; old?: unknown; new?: unknown }[], origin = "ui"): ActivityItem => ({
  id,
  kind: "edit",
  at,
  actorId,
  actorName: actorId,
  data: { origin, changes },
});

describe("[ops-ui] record tab from the URL hash", () => {
  test("known hashes select their tab; anything else is Activity", () => {
    assert.equal(tabFromHash("#comments"), "comments");
    assert.equal(tabFromHash("#notes"), "notes");
    assert.equal(tabFromHash("#attachments"), "attachments");
    assert.equal(tabFromHash("#activity"), "activity");
    assert.equal(tabFromHash(""), "activity");
    assert.equal(tabFromHash("#nope"), "activity");
    assert.equal(tabFromHash("#COMMENTS"), "activity");
  });
  test("hashForTab round-trips", () => {
    for (const t of ["activity", "comments", "notes", "attachments"] as const) assert.equal(tabFromHash(hashForTab(t)), t);
  });
});

describe("[ops-ui] activity edit collapsing", () => {
  test("consecutive edits by one person merge: oldest old, newest new, newest id and time", () => {
    const out = collapseEdits([
      edit("3", "2026-09-30T10:10:00Z", "a", [{ column: "name", old: "y", new: "z" }]),
      edit("2", "2026-09-30T10:05:00Z", "a", [{ column: "name", old: "x", new: "y" }, { column: "amount", old: 1, new: 2 }]),
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].id, "3");
    assert.deepEqual(out[0].data.changes, [
      { column: "name", old: "x", new: "z" },
      { column: "amount", old: 1, new: 2 },
    ]);
  });
  test("different people, origins, or a comment in between do not merge", () => {
    const base = [edit("2", "2026-09-30T10:05:00Z", "a", [{ column: "n", old: 1, new: 2 }]), edit("1", "2026-09-30T10:04:00Z", "b", [{ column: "n", old: 0, new: 1 }])];
    assert.equal(collapseEdits(base).length, 2);
    assert.equal(collapseEdits([base[0], edit("1", "2026-09-30T10:04:00Z", "a", [{ column: "n", old: 0, new: 1 }], "api")]).length, 2);
    const comment: ActivityItem = { id: "c", kind: "comment", at: "2026-09-30T10:04:30Z", actorId: "a", actorName: "a", data: {} };
    assert.equal(collapseEdits([base[0], comment, edit("1", "2026-09-30T10:04:00Z", "a", [{ column: "n", old: 0, new: 1 }])]).length, 3);
  });
  test("null actors never merge and a run is at most 15 minutes", () => {
    assert.equal(collapseEdits([edit("2", "2026-09-30T10:05:00Z", null, [{ column: "n" }]), edit("1", "2026-09-30T10:04:00Z", null, [{ column: "n" }])]).length, 2);
    assert.equal(
      collapseEdits([edit("2", "2026-09-30T10:30:00Z", "a", [{ column: "n", old: 1, new: 2 }]), edit("1", "2026-09-30T10:00:00Z", "a", [{ column: "n", old: 0, new: 1 }])]).length,
      2,
    );
  });
  test("a merge that cancels out is not made, and already-merged input is stable", () => {
    const items = [edit("2", "2026-09-30T10:05:00Z", "a", [{ column: "n", old: 1, new: 0 }]), edit("1", "2026-09-30T10:04:00Z", "a", [{ column: "n", old: 0, new: 1 }])];
    assert.equal(collapseEdits(items).length, 2);
    assert.deepEqual(collapseEdits(collapseEdits(items)), collapseEdits(items));
  });
});

describe("[ops-ui] mention tokens", () => {
  test("activeMention finds the @word before the caret", () => {
    assert.deepEqual(activeMention("hi @Ca", 6), { start: 3, query: "Ca" });
    assert.deepEqual(activeMention("hi @", 4), { start: 3, query: "" });
    assert.deepEqual(activeMention("@a", 2), { start: 0, query: "a" });
    assert.equal(activeMention("mail me@x.com", 13), null); // an @ inside a word is not a mention
    assert.equal(activeMention("hi @Carol please", 16), null);
    assert.equal(activeMention("hi there", 8), null);
  });
  test("insertMention replaces the token and returns the caret after it", () => {
    assert.deepEqual(insertMention("hi @Ca there", 3, 6, "Carol Singh"), { text: "hi @Carol Singh there", caret: 16 });
    assert.deepEqual(insertMention("@", 0, 1, "Dave"), { text: "@Dave ", caret: 6 });
  });
  test("mentionsIn sends ids of picked people still named in the body, once each", () => {
    const picked = [
      { userId: "u1", name: "Carol" },
      { userId: "u2", name: "Dave" },
      { userId: "u1", name: "Carol" },
    ];
    assert.deepEqual(mentionsIn("@Carol please check", picked), ["u1"]);
    assert.deepEqual(mentionsIn("no one", picked), []);
    assert.deepEqual(mentionsIn("@Dave and @Carol", picked), ["u2", "u1"]);
    assert.deepEqual(mentionsIn("@Carolina", [{ userId: "u1", name: "Carol" }]), []);
  });
});

describe("[ops-ui] attachment upload validation", () => {
  const ok = { name: "sample.pdf", size: 1000, type: "application/pdf" };
  test("accepts an allowed file", () => assert.equal(validateUpload(ok), null));
  test("refuses over 25 MB, long names, disallowed types and empty files", () => {
    assert.match(validateUpload({ ...ok, size: 26_214_401 })!, /25 MB/);
    assert.equal(validateUpload({ ...ok, size: 26_214_400 }), null);
    assert.match(validateUpload({ ...ok, name: `${"a".repeat(252)}.pdf` })!, /255/);
    assert.equal(validateUpload({ ...ok, name: `${"a".repeat(251)}.pdf` }), null);
    assert.match(validateUpload({ name: "x.html", size: 5, type: "text/html" })!, /not allowed/);
    assert.match(validateUpload({ name: "x.pdf", size: 5, type: "image/png" })!, /not allowed/);
    assert.match(validateUpload({ ...ok, size: 0 })!, /empty/);
  });
});

describe("[ops-ui] collab error messages", () => {
  const err = (code: string, message = "server text") => new PlatformHttpError(400, code as never, message);
  test("known codes get clear text", () => {
    assert.match(collabErrorMessage(err("empty_body")), /empty/i);
    assert.match(collabErrorMessage(err("too_long")), /too long/i);
    assert.match(collabErrorMessage(err("file_too_large")), /25 MB/);
    assert.match(collabErrorMessage(err("mime_not_allowed")), /not allowed/);
    assert.match(collabErrorMessage(err("not_active_member")), /active member/);
    assert.match(collabErrorMessage(err("not_author", "")), /author/);
    assert.match(collabErrorMessage(err("not_uploader")), /uploader/);
  });
  test("not_author prefers the server's message", () => {
    assert.equal(collabErrorMessage(err("not_author", "Only the author can edit this comment")), "Only the author can edit this comment");
  });
  test("other API errors show their message; non-API errors get a generic one", () => {
    assert.equal(collabErrorMessage(err("forbidden", "No access")), "No access");
    assert.match(collabErrorMessage(new Error("boom")), /went wrong/i);
  });
});

describe("[ops-ui] mentionSegments", () => {
  test("does not highlight a prefix of a longer name and prefers the longest name", async () => {
    assert.deepEqual(mentionSegments("hi @Alice and @Al.", ["Al", "Alice"]), [
      { text: "hi ", mention: false },
      { text: "@Alice", mention: true },
      { text: " and ", mention: false },
      { text: "@Al", mention: true },
      { text: ".", mention: false },
    ]);
    assert.deepEqual(mentionSegments("@Alicia x@Al", ["Al"]), [{ text: "@Alicia x@Al", mention: false }]);
  });
});

describe("[ops-ui] createLatestSaver", () => {
  test("sends serially and ends with the last requested value", async () => {
    const sent: number[][] = [];
    const settled: boolean[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const save = createLatestSaver<number[]>(
      async (v) => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        sent.push(v);
        inFlight--;
      },
      { onSettled: (q) => void settled.push(q) },
    );
    save([1]);
    save([1, 2]);
    save([1, 2, 3]);
    for (let i = 0; i < 200 && settled.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(maxInFlight, 1);
    assert.deepEqual(sent, [[1], [1, 2, 3]]);
    assert.deepEqual(settled, [true, false]);
  });

  test("keeps going after a failed send", async () => {
    const errors: unknown[] = [];
    const sent: number[] = [];
    const save = createLatestSaver<number>(
      async (v) => {
        await new Promise((r) => setTimeout(r, 2));
        if (v === 1) throw new Error("boom");
        sent.push(v);
      },
      { onError: (e) => errors.push(e) },
    );
    save(1);
    save(2);
    for (let i = 0; i < 200 && sent.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(errors.length, 1);
    assert.deepEqual(sent, [2]);
  });

  test("a value requested while onSettled is awaiting is still sent", async () => {
    const sent: number[] = [];
    let save: (v: number) => void = () => {};
    save = createLatestSaver<number>(
      async (v) => {
        sent.push(v);
      },
      {
        onSettled: async (q) => {
          if (!q && sent.length === 1) {
            await new Promise((r) => setTimeout(r, 5));
            save(2);
          }
        },
      },
    );
    save(1);
    for (let i = 0; i < 200 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(sent, [1, 2]);
  });
});

describe("[ops-ui] restrictActivityToColumns", () => {
  const items: ActivityItem[] = [
    edit("a", "2026-01-01T00:00:10Z", "u1", [{ column: "notes", old: "x", new: "y" }, { column: "name", old: "a", new: "b" }]),
    edit("b", "2026-01-01T00:00:05Z", "u1", [{ column: "notes", old: "y", new: "z" }]),
    { ...edit("c", "2026-01-01T00:00:01Z", null, []), kind: "created", data: {} },
  ];
  test("drops hidden columns from changes and edits left empty, keeps created", () => {
    const out = restrictActivityToColumns(items, { notes: "hidden", name: "read" });
    assert.deepEqual(out.map((i) => i.id), ["a", "c"]);
    assert.deepEqual(out[0].data.changes, [{ column: "name", old: "a", new: "b" }]);
  });
  test("leaves everything when nothing is hidden", () => {
    assert.equal(restrictActivityToColumns(items, { notes: "read", name: "edit" }).length, 3);
  });
});
