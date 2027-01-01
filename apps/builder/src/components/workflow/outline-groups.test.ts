import assert from "node:assert/strict";
import { describe, test as it } from "node:test";
import type { StateDTO, TransitionDTO } from "@wb/types";
import { outlineGroups } from "./outline-groups.ts";

const s = (key: string, x: number, y: number) => ({ id: key, key, name: key, position: { x, y } }) as StateDTO;
const t = (key: string, from: string, to: string) => ({ id: key, key, name: key, fromStateKey: from, toStateKey: to }) as TransitionDTO;

describe("[builder-ui] workflow outline groups", () => {
  it("orders states top to bottom, then left to right, with their outgoing transitions", () => {
    const g = outlineGroups([s("b", 200, 0), s("c", 0, 100), s("a", 0, 0)], [t("go", "a", "b"), t("end", "b", "c")]);
    assert.deepEqual(g.map((x) => x.state?.key), ["a", "b", "c"]);
    assert.deepEqual(g[0].transitions.map((x) => x.key), ["go"]);
    assert.deepEqual(g[2].transitions, []);
  });
  it("lists transitions from anywhere first, under no state", () => {
    const g = outlineGroups([s("a", 0, 0)], [t("cancel", "", "a"), t("go", "a", "a")]);
    assert.equal(g[0].state, null);
    assert.deepEqual(g[0].transitions.map((x) => x.key), ["cancel"]);
    assert.deepEqual(g[1].transitions.map((x) => x.key), ["go"]);
  });
});
