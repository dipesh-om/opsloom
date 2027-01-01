import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Problem, RuleDraftSaveRequest } from "@wb/types";
import { createAutosave } from "../../lib/autosave.ts";
import {
  definitionOf, draftReducer, emptyFields, initDraft, parseDefault, parseJsonTab, renameKey, statusText, toSaveRequest,
  type DraftState,
} from "./draft-state.ts";

const start = () => initDraft(emptyFields("expression", "Late fee"));
const problem = (message: string): Problem => ({ level: "error", code: "x", message });

describe("[rules] draftReducer", () => {
  test("an edit marks the draft unsaved and bumps the generation", () => {
    const s = draftReducer(start(), { type: "edit", patch: { name: "Late fee v2" } });
    assert.equal(s.fields.name, "Late fee v2");
    assert.equal(s.gen, 1);
    assert.equal(s.status, "unsaved");
  });

  test("a response for the newest edit marks it saved and keeps the server problems", () => {
    let s = draftReducer(start(), { type: "edit", patch: { name: "A" } });
    s = draftReducer(s, { type: "saving", gen: 1 });
    assert.equal(s.status, "saving");
    s = draftReducer(s, { type: "saved", gen: 1, problems: [problem("p")] });
    assert.equal(s.status, "saved");
    assert.deepEqual(s.serverProblems.map((p) => p.message), ["p"]);
  });

  test("a stale response never overwrites newer edits or marks them saved", () => {
    let s = draftReducer(start(), { type: "edit", patch: { name: "A" } });
    s = draftReducer(s, { type: "saving", gen: 1 });
    s = draftReducer(s, { type: "edit", patch: { name: "AB" } });
    s = draftReducer(s, { type: "saved", gen: 1, problems: [problem("old")] });
    assert.equal(s.fields.name, "AB");
    assert.equal(s.status, "unsaved");
    assert.deepEqual(s.serverProblems, []);
    s = draftReducer(s, { type: "saved", gen: 2, problems: [] });
    assert.equal(s.status, "saved");
    assert.equal(s.fields.name, "AB");
  });

  test("a stale failure is ignored; the newest failure shows and a new edit clears it", () => {
    let s = draftReducer(start(), { type: "edit", patch: { name: "A" } });
    s = draftReducer(s, { type: "edit", patch: { name: "AB" } });
    s = draftReducer(s, { type: "failed", gen: 1, message: "old" });
    assert.equal(s.status, "unsaved");
    s = draftReducer(s, { type: "failed", gen: 2, message: "Network" });
    assert.equal(s.status, "error");
    assert.equal(statusText(s), "Not saved: Network");
    s = draftReducer(s, { type: "edit", patch: { name: "ABC" } });
    assert.equal(s.status, "unsaved");
  });

  test("unsaved -> saving -> saved for a matching generation; a mismatched one is ignored", () => {
    let s = draftReducer(start(), { type: "edit", patch: { name: "A" } });
    assert.equal(draftReducer(s, { type: "saving", gen: 5 }), s);
    s = draftReducer(s, { type: "saving", gen: 1 });
    assert.equal(s.status, "saving");
    s = draftReducer(s, { type: "saved", gen: 1, problems: [] });
    assert.equal(s.status, "saved");
  });

  test("a retry of a failed save goes error -> saving", () => {
    let s = draftReducer(start(), { type: "edit", patch: { name: "A" } });
    s = draftReducer(s, { type: "saving", gen: 1 });
    s = draftReducer(s, { type: "failed", gen: 1, message: "Network" });
    assert.equal(s.status, "error");
    assert.equal(draftReducer(s, { type: "saving", gen: 2 }), s);
    s = draftReducer(s, { type: "saving", gen: 1 });
    assert.equal(s.status, "saving");
    assert.equal(s.error, null);
  });

  test("an edit that changes nothing is not an edit", () => {
    const s0: DraftState = start();
    assert.equal(draftReducer(s0, { type: "edit", patch: { name: "Late fee" } }), s0);
  });
});

describe("[rules] edits debounce through the autosave", () => {
  test("a burst of edits saves once, with the newest fields", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sent: RuleDraftSaveRequest[] = [];
    let state = start();
    const saver = createAutosave<RuleDraftSaveRequest>(
      async (draft, gen) => {
        sent.push(draft);
        state = draftReducer(state, { type: "saved", gen, problems: [] });
      },
      { debounceMs: 600 },
    );
    for (const name of ["A", "AB", "ABC"]) {
      state = draftReducer(state, { type: "edit", patch: { name } });
      saver.push(toSaveRequest(state.fields));
      t.mock.timers.tick(200);
    }
    assert.equal(sent.length, 0);
    t.mock.timers.tick(600);
    await saver.flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].name, "ABC");
    assert.equal(state.status, "saved");
  });

  test("a slow older response arriving after newer edits leaves them intact", () => {
    let s = draftReducer(start(), { type: "edit", patch: { name: "A" } });
    s = draftReducer(s, { type: "saving", gen: 1 });
    s = draftReducer(s, { type: "edit", patch: { name: "AB" } });
    const after = draftReducer(s, { type: "saved", gen: 1, problems: [] });
    assert.deepEqual(after.fields, s.fields);
  });
});

describe("[rules] helpers", () => {
  test("toSaveRequest and definitionOf carry the fields", () => {
    const f = emptyFields("code", "Calc");
    const req = toSaveRequest(f);
    assert.equal(req.name, "Calc");
    assert.deepEqual(Object.keys(req).sort(), ["body", "description", "inputs", "name", "output", "params", "tests"]);
    const def = definitionOf("code", f);
    assert.equal(def.kind, "code");
    assert.deepEqual(def.body, f.body);
  });

  test("renameKey keeps the order and refuses a taken or empty name", () => {
    const m = { a: 1, b: 2, c: 3 };
    assert.deepEqual(Object.keys(renameKey(m, "b", "x") ?? {}), ["a", "x", "c"]);
    assert.equal(renameKey(m, "b", "c"), null);
    assert.equal(renameKey(m, "b", ""), null);
    assert.equal(renameKey(m, "b", "b"), m);
  });

  test("parseDefault reads a typed default and rejects a wrong one", () => {
    assert.deepEqual(parseDefault("number", "12.5"), { ok: true, value: 12.5 });
    assert.deepEqual(parseDefault("number", "abc"), { ok: false, error: "Not a number" });
    assert.deepEqual(parseDefault("boolean", "true"), { ok: true, value: true });
    assert.deepEqual(parseDefault("text", ""), { ok: true, value: undefined });
    assert.deepEqual(parseDefault("text", "hi"), { ok: true, value: "hi" });
    assert.equal(parseDefault("date", "2026-10-02").ok, true);
    assert.equal(parseDefault("date", "2 Oct").ok, false);
  });

  test("parseJsonTab accepts a definition object and rejects the rest", () => {
    const ok = parseJsonTab(JSON.stringify({ inputs: {}, params: {}, body: 1, output: { type: "number" }, tests: [] }));
    assert.equal(ok.ok, true);
    assert.equal(parseJsonTab("{nope").ok, false);
    assert.equal(parseJsonTab("[1]").ok, false);
    const unknown = parseJsonTab(JSON.stringify({ kind: "code" }));
    assert.equal(unknown.ok, false);
  });

  test("parseJsonTab rejects malformed input, param and output entries", () => {
    for (const bad of [{ inputs: { a: null } }, { inputs: { a: 3 } }, { params: { p: { type: null } } }, { inputs: { a: {} } }, { output: { type: null } }, { output: { type: 5 } }]) {
      const r = parseJsonTab(JSON.stringify(bad));
      assert.equal(r.ok, false, JSON.stringify(bad));
      if (!r.ok) assert.ok(r.error.length > 0);
    }
    const r = parseJsonTab(JSON.stringify({ inputs: { a: null } }));
    assert.equal(r.ok === false && r.error.includes("inputs.a"), true);
    assert.equal(parseJsonTab(JSON.stringify({ inputs: { a: { type: { list: "number" }, required: true } }, output: { type: "text" } })).ok, true);
  });

  test("saving is set only for the current generation and a failed save keeps no stale problems", () => {
    const p = [{ level: "error" as const, code: "x", message: "m" }];
    let s = initDraft(emptyFields("expression", "r"));
    s = draftReducer(s, { type: "edit", patch: { body: 1 } });
    s = draftReducer(s, { type: "saved", gen: 1, problems: p });
    assert.equal(s.serverProblems.length, 1);
    s = draftReducer(s, { type: "edit", patch: { body: 2 } });
    assert.equal(s.serverProblems.length, 0);
    s = draftReducer(s, { type: "saved", gen: 2, problems: p });
    s = draftReducer(s, { type: "edit", patch: { body: 3 } });
    s = draftReducer(s, { type: "failed", gen: 3, message: "boom" });
    assert.equal(s.serverProblems.length, 0);
    assert.equal(draftReducer(s, { type: "saving", gen: 2 }), s);
  });
});
