import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PanelSource } from "@wb/types";
import { actionPanelState, loadPanelSource, updatedText, type PanelData } from "./panel-view.ts";
import { mappedValues } from "./runtime.ts";
import type { FormAction, FormField } from "../logic/types.ts";
import { def } from "./test-fixtures.ts";

const link: PanelSource = { kind: "link", column: "asset" };
const view: PanelSource = { kind: "view", view: "past_inspections" };
const action: Extract<PanelSource, { kind: "action" }> = { kind: "action", action: "lookup", show: { Owner: "$.owner.name", Score: "$.score" } };

const data = (over: Partial<PanelData> = {}): PanelData => ({
  readLinked: async () => ({ name: "Pump 7", site: "North", secret: "x" }),
  readView: async () => ({ columns: [{ key: "date", label: "Date" }, { key: "result" }], rows: [{ date: "2026-10-01", result: "pass" }, { date: "2026-10-09", result: null }] }),
  ...over,
});

const noAt = <T extends object>(s: T): Omit<T, "at"> => {
  const { at: _at, ...rest } = s as T & { at?: number };
  void _at;
  return rest;
};

describe("[forms] panel field (state)", () => {
  test("Last updated shows seconds, so a refresh a second later reads differently", () => {
    const t0 = new Date(2026, 9, 30, 10, 42, 7).getTime();
    assert.notEqual(updatedText(t0), updatedText(t0 + 1100));
    assert.match(updatedText(t0), /^Last updated .*42.*07/);
  });

  test("link panel refresh updates Last updated", async () => {
    const first = await loadPanelSource(link, undefined, data());
    await new Promise((r) => setTimeout(r, 5));
    const again = await loadPanelSource(link, undefined, data());
    assert.ok(first.kind === "pairs" && again.kind === "pairs" && first.at !== undefined && again.at! > first.at);
    const v = await loadPanelSource(view, undefined, data());
    assert.ok(v.kind === "table" && typeof v.at === "number");
  });

  test("link panel shows the chosen columns of the linked record", async () => {
    let asked: unknown[] = [];
    const s = await loadPanelSource(link, ["site", "name"], data({ readLinked: async (...a) => ((asked = a), { name: "Pump 7", site: "North" }) }));
    assert.deepEqual(asked, ["asset", ["site", "name"]]);
    assert.deepEqual(noAt(s), { kind: "pairs", pairs: [{ label: "Site", value: "North" }, { label: "Name", value: "Pump 7" }] });
  });

  test("link panel with nothing linked says so", async () => {
    assert.deepEqual(await loadPanelSource(link, undefined, data({ readLinked: async () => null })), { kind: "empty", message: "Nothing linked yet" });
  });

  test("view panel shows the view rows as a small table", async () => {
    const s = await loadPanelSource(view, undefined, data());
    assert.deepEqual(noAt(s), {
      kind: "table",
      columns: [{ key: "date", label: "Date" }, { key: "result", label: "Result" }],
      rows: [["2026-10-01", "pass"], ["2026-10-09", "—"]],
    });
  });

  test("a hidden column is not shown (host returns only visible columns)", async () => {
    const link2 = await loadPanelSource(link, ["name", "salary"], data({ readLinked: async () => ({ name: "Pump 7" }) }));
    assert.deepEqual(noAt(link2), { kind: "pairs", pairs: [{ label: "Name", value: "Pump 7" }] });
    const view2 = await loadPanelSource(view, ["result", "cost"], data());
    assert.equal(view2.kind === "table" && view2.columns.map((c) => c.key).join(), "result");
  });

  test("a failing source shows its one-line message and does not throw", async () => {
    const s = await loadPanelSource(link, undefined, data({ readLinked: async () => { throw new Error("Not found\nstack line"); } }));
    assert.deepEqual(s, { kind: "error", message: "Not found" });
    assert.equal((await loadPanelSource(view, undefined, undefined)).kind, "error");
  });

  test("action panel shows the mapped results and Last updated", () => {
    const s = actionPanelState(action, { lookup: { owner: { name: "Asha" }, score: 0 } }, { lookup: { state: "ok", at: 1700000000000 } });
    assert.deepEqual(s, { kind: "pairs", pairs: [{ label: "Owner", value: "Asha" }, { label: "Score", value: "0" }], at: 1700000000000 });
    assert.deepEqual(actionPanelState(action, {}, {}), { kind: "empty", message: "Not loaded yet" });
    assert.equal(actionPanelState(action, {}, { lookup: { state: "running" } }).kind, "loading");
    assert.deepEqual(actionPanelState(action, {}, { lookup: { state: "error", message: "Timed out" } }), { kind: "error", message: "Timed out" });
    // a refresh keeps the old result on screen while it runs
    assert.equal(actionPanelState(action, { lookup: { score: 1 } }, { lookup: { state: "running" } }).kind, "pairs");
  });

  test("panel action results never enter form values", () => {
    const fields: FormField[] = [
      { key: "score", type: "number" },
      { key: "owner", type: "text" },
      { key: "info", type: "panel", rules: { source: action } },
    ];
    // a panel-only action has no `map`: a result key equal to a field key writes nothing
    const panelOnly: FormAction = { id: "lookup", operation: "mock.lookup", trigger: { on_load: true }, inputs: {} } as FormAction;
    assert.deepEqual(mappedValues(def(fields, [panelOnly]), { score: 9, owner: "x", info: "y" }, panelOnly), {});
    // even a map aimed at the panel key itself is dropped
    assert.deepEqual(mappedValues(def(fields), { v: 1 }, { map: { info: "$.v" } }), {});
  });
});
