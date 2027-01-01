import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildFragment, freeKey, parseFragment, planPaste, type Fragment } from "./fragment.ts";

const st = (key: string, over: object = {}) => ({ id: `id-${key}`, versionId: "v", signalUrl: null, key, name: key, kind: "normal", position: { x: 10, y: 20 }, waitsForSignal: false, color: "", ...over });
const tr = (key: string, from: string, to: string, over: object = {}) => ({ id: `id-${key}`, versionId: "v", formVersionId: null, key, name: key, fromStateKey: from, toStateKey: to, formId: null, inputSchema: null, isAutomatic: false, priority: 0, checks: [], preCalls: [], transforms: [], mappings: {}, onPrecheckFailure: null, readAs: "actor", commitEffects: [], systemOnly: false, ...over });
const graph = { states: [st("a", { kind: "initial" }), st("b")], transitions: [tr("loop", "a", "a"), tr("go", "a", "b")] } as never;

describe("[builder-ui] copy and paste of states and transitions", () => {
  test("a state copies with its self-loops only; a transition copies alone; nothing selected copies nothing", () => {
    const s = buildFragment("ws", graph, { kind: "state", id: "id-a" })!;
    assert.deepEqual(s.states.map((x) => x.key), ["a"]);
    assert.deepEqual(s.transitions.map((x) => x.key), ["loop"]);
    assert.deepEqual(buildFragment("ws", graph, { kind: "transition", id: "id-go" })!.transitions.map((x) => x.key), ["go"]);
    assert.equal(buildFragment("ws", graph, null), null);
    assert.equal(buildFragment("ws", graph, { kind: "state", id: "nope" }), null);
  });
  test("parse: not a fragment is silent, a bad version or size is an error", () => {
    assert.deepEqual(parseFragment("hello"), { ok: false, error: null });
    assert.deepEqual(parseFragment("{not json wb.workflow-fragment"), { ok: false, error: null });
    const f = buildFragment("ws", graph, { kind: "state", id: "id-a" })!;
    assert.equal(parseFragment(JSON.stringify(f)).ok, true);
    assert.match(String((parseFragment(JSON.stringify({ ...f, formatVersion: 2 })) as { error: string }).error), /Unsupported/);
    assert.match(String((parseFragment(JSON.stringify({ ...f, states: Array(51).fill(f.states[0]) })) as { error: string }).error), /too large/);
  });
  test("keys: first free suffix", () => {
    assert.equal(freeKey("a", new Set()), "a");
    assert.equal(freeKey("a", new Set(["a"])), "a_2");
    assert.equal(freeKey("a_2", new Set(["a", "a_2", "a_3"])), "a_4");
  });
  test("paste: clashing keys renamed, self-loop follows its state, second initial becomes normal, position offset", () => {
    const f = buildFragment("ws", graph, { kind: "state", id: "id-a" })!;
    const p = planPaste(f, "ws", { stateKeys: ["a", "b"], transitionKeys: ["loop", "go"], hasInitial: true }) as Exclude<ReturnType<typeof planPaste>, { error: string }>;
    assert.deepEqual(p.states.map((s) => [s.key, s.kind, s.position]), [["a_2", "normal", { x: 50, y: 60 }]]);
    assert.deepEqual(p.transitions.map((t) => [t.key, t.fromStateKey, t.toStateKey]), [["loop_2", "a_2", "a_2"]]);
    assert.deepEqual(p.dropped, []);
  });
  test("paste: a lone transition needs its states in the draft, else it is dropped and said so", () => {
    const f = buildFragment("ws", graph, { kind: "transition", id: "id-go" })!;
    const ok = planPaste(f, "ws", { stateKeys: ["a", "b"], transitionKeys: ["go"], hasInitial: true }) as { transitions: { key: string }[] };
    assert.deepEqual(ok.transitions.map((t) => t.key), ["go_2"]);
    const lost = planPaste(f, "ws", { stateKeys: ["a"], transitionKeys: [], hasInitial: true }) as { transitions: unknown[]; dropped: string[] };
    assert.equal(lost.transitions.length, 0);
    assert.match(lost.dropped[0]!, /state 'b' is not in this draft/);
  });
  test("paste: refused in another workspace; fireTransition to a transition that is not copied is removed", () => {
    const f = buildFragment("ws", graph, { kind: "transition", id: "id-go" })! as Fragment;
    assert.match((planPaste(f, "other", { stateKeys: [], transitionKeys: [], hasInitial: false }) as { error: string }).error, /another workspace/);
    const g = { ...f, transitions: [{ ...f.transitions[0]!, onPrecheckFailure: { notify: ["x"], fireTransition: "elsewhere" } }] };
    const p = planPaste(g, "ws", { stateKeys: ["a", "b"], transitionKeys: [], hasInitial: true }) as { transitions: { onPrecheckFailure: { fireTransition?: string; notify?: string[] } }[] };
    assert.equal(p.transitions[0]!.onPrecheckFailure.fireTransition, undefined);
    assert.deepEqual(p.transitions[0]!.onPrecheckFailure.notify, ["x"]);
  });
  test("paste: a follow-up transition in the draft is kept, one that is not found is cleared and said so, a dropped one is not remapped", () => {
    const f = buildFragment("ws", graph, { kind: "transition", id: "id-go" })! as Fragment;
    const t0 = f.transitions[0]!;
    const run = (fire: string, keys: string[]) => planPaste({ ...f, transitions: [{ ...t0, onPrecheckFailure: { fireTransition: fire } }] }, "ws", { stateKeys: ["a", "b"], transitionKeys: keys, hasInitial: true }) as { transitions: { onPrecheckFailure: { fireTransition?: string } }[]; dropped: string[] };
    assert.equal(run("loop", ["loop"]).transitions[0]!.onPrecheckFailure.fireTransition, "loop");
    const lost = run("nowhere", []);
    assert.equal(lost.transitions[0]!.onPrecheckFailure.fireTransition, undefined);
    assert.match(lost.dropped[0]!, /nowhere/);
  });
  test("parse: rows that are not objects with a key and name are a damaged copy", () => {
    const f = buildFragment("ws", graph, { kind: "state", id: "id-a" })!;
    for (const bad of [{ ...f, states: [null] }, { ...f, states: [{ key: 1, name: "x" }] }, { ...f, states: [{ key: "k", name: "x", position: { x: "a", y: 1 } }] }]) assert.match(String((parseFragment(JSON.stringify(bad)) as { error: string }).error), /damaged/);
  });
  test("paste: fields outside the input shape are not sent", () => {
    const f = buildFragment("ws", graph, { kind: "state", id: "id-a" })! as Fragment;
    const p = planPaste({ ...f, states: [{ ...f.states[0]!, id: "x", versionId: "v" } as never] }, "ws", { stateKeys: [], transitionKeys: [], hasInitial: false }) as { states: object[] };
    assert.equal("id" in p.states[0]!, false);
  });
});
