import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { edgeLabelLift, placeLabels, placeLabelsWithLeaders } from "./edge-lift.ts";

describe("[builder-ui] where a transition label rides", () => {
  test("a transition to the next state keeps its label between the two", () => {
    assert.equal(edgeLabelLift({ sourceX: 168, sourceY: 0, targetX: 260, targetY: 0 }), 0);
  });

  test("a transition that runs past other states in a row lifts its label above the row, clear of the nodes", () => {
    assert.ok(edgeLabelLift({ sourceX: 168, sourceY: 0, targetX: 900, targetY: 10 }) <= -64);
  });

  test("a transition between rows is left alone", () => {
    assert.equal(edgeLabelLift({ sourceX: 168, sourceY: 0, targetX: 900, targetY: 300 }), 0);
  });
});

describe("[builder-ui] transition labels are placed clear of states and of each other", () => {
  const node = { x: 200, y: 100, w: 168, h: 76 };
  const one = (x: number, y: number, id = "a") => ({ id, x, y, w: 100, h: 26 });

  test("a label in open space does not move", () => {
    assert.equal(placeLabels([one(600, 300)], [node]).get("a"), 0);
  });

  test("a label cut into a state moves straight up or down until it is clear of it", () => {
    const dy = placeLabels([one(280, 130)], [node]).get("a")!;
    assert.notEqual(dy, 0);
    const top = 130 + dy - 13;
    assert.ok(top + 26 <= node.y || top >= node.y + node.h);
  });

  test("two labels on the same point end on different places", () => {
    const m = placeLabels([one(600, 300, "a"), one(600, 300, "b")], []);
    assert.equal(m.get("a"), 0);
    assert.ok(Math.abs(m.get("b")!) >= 26);
  });

  test("a label with no clear place within reach stays where it is", () => {
    const wall = { x: 0, y: -1000, w: 2000, h: 3000 };
    assert.equal(placeLabels([one(280, 130)], [wall]).get("a"), 0);
  });

  test("a label moved off a state is not left on another label", () => {
    const m = placeLabels([one(280, 40, "a"), one(280, 130, "b")], [node]);
    const rect = (y: number, dy: number) => ({ top: y + dy - 13, bottom: y + dy + 13 });
    const a = rect(40, m.get("a")!);
    const b = rect(130, m.get("b")!);
    assert.ok(a.bottom <= b.top || b.bottom <= a.top);
  });
});

describe("[builder-ui] a dense graph: labels with no clear place on their edge are tied to it by a leader, never left on a state or a label", () => {
  // the shape of a real twelve-state lifecycle: twelve states in a few rows and 39 transitions whose midpoints land between and on them
  const cols = [0, 260, 520, 780, 1040];
  const nodes = [0, 1, 2].flatMap((r) => cols.map((x) => ({ x, y: r * 150, w: 168, h: 76 })));
  const labels = Array.from({ length: 39 }, (_, i) => ({ id: `t${String(i).padStart(2, "0")}`, x: 90 + (i % 6) * 190, y: 38 + (i % 3) * 150 + (i % 2) * 20, w: 110, h: 26 }));
  const boxes = (m: Map<string, { dx: number; dy: number }>) => labels.map((l) => ({ id: l.id, x: l.x + m.get(l.id)!.dx - l.w / 2, y: l.y + m.get(l.id)!.dy - l.h / 2, w: l.w, h: l.h }));
  const hit = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  test("placing them one way (up or down only) leaves labels on states or on each other: the defect", () => {
    const m = placeLabels(labels, nodes);
    const b = boxes(new Map([...m].map(([k, dy]) => [k, { dx: 0, dy }])));
    const onNode = b.filter((l) => nodes.some((n) => hit(l, n))).length;
    const pairs = b.flatMap((l, i) => b.slice(i + 1).filter((q) => hit(l, q)));
    assert.ok(onNode + pairs.length > 0);
  });

  test("with leaders, no label is on a state and no two labels overlap", () => {
    const m = placeLabelsWithLeaders(labels, nodes);
    const b = boxes(m);
    assert.deepEqual(b.filter((l) => nodes.some((n) => hit(l, n))).map((l) => l.id), []);
    assert.deepEqual(b.flatMap((l, i) => b.slice(i + 1).filter((q) => hit(l, q)).map((q) => `${l.id}x${q.id}`)), []);
  });

  test("a label that is not on its own edge point any more has a leader; one that did not move has none", () => {
    const m = placeLabelsWithLeaders(labels, nodes);
    for (const l of labels) {
      const p = m.get(l.id)!;
      if (p.dx !== 0 || Math.abs(p.dy) > 48) assert.equal(p.leader, true, l.id);
    }
    assert.equal(placeLabelsWithLeaders([{ id: "a", x: 2000, y: 2000, w: 100, h: 26 }], nodes).get("a")!.leader, false);
  });
});
