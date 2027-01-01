import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { kindChange } from "./kind-change.ts";

const s = (id: string, kind: "initial" | "normal" | "final" | "error", name = id) => ({ id, key: id, name, kind });
const all = [s("a", "initial", "Start"), s("b", "normal"), s("c", "final")];

describe("[builder-ui] state kind change", () => {
  test("a second Start is blocked and names the current one", () => assert.deepEqual(kindChange(all[1]!, "initial", all, []), { block: '"Start" is already the Start state. Make it a Step first, then pick Start here.' }));
  test("demoting the only Start, or the only Done, asks first", () => {
    assert.ok("confirm" in kindChange(all[0]!, "normal", all, [])!);
    assert.ok("confirm" in kindChange(all[2]!, "normal", all, [])!);
  });
  test("another Done or Start elsewhere means no question", () => {
    assert.equal(kindChange(all[2]!, "normal", [...all, s("d", "error")], []), null);
    assert.equal(kindChange(all[0]!, "normal", [...all, s("e", "initial")], []), null);
  });
  test("making a state with exits Done asks, with the count", () => {
    const r = kindChange(all[1]!, "final", all, [{ fromStateKey: "b" }, { fromStateKey: "b" }, { fromStateKey: "a" }]);
    assert.deepEqual(r, { confirm: "A Done or Failed state ends the run, so its 2 transitions out would never fire." });
  });
  test("Done to Failed keeps a finishing state: no question", () => assert.equal(kindChange(all[2]!, "error", all, []), null));
  test("the same kind is no change", () => assert.equal(kindChange(all[1]!, "normal", all, []), null));
});
