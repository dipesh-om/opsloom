import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tk } from "./keys.ts";

describe("[ops-ui] query keys", () => {
  test("rows keys share the table prefix so one invalidation covers every page/filter", () => {
    assert.deepEqual(tk.rows("t1"), ["table", "t1", "rows"]);
    assert.deepEqual(tk.rows("t1", { f: "x" }).slice(0, 3), tk.rows("t1"));
    assert.deepEqual(tk.facets("t1", "c", { f: "x" }).slice(0, 2), ["table", "t1"]);
  });

  test("params are appended as the last element only when given", () => {
    assert.deepEqual(tk.rows("t1", { f: "x" }), ["table", "t1", "rows", { f: "x" }]);
    assert.equal(tk.rows("t1").length, 3);
    assert.deepEqual(tk.facets("t1", "c"), ["table", "t1", "facets", "c"]);
    assert.deepEqual(tk.facets("t1", "c", { q: "a" }), ["table", "t1", "facets", "c", { q: "a" }]);
    assert.deepEqual(tk.groups("t1", "c"), ["table", "t1", "groups", "c"]);
    assert.deepEqual(tk.activity("t1", "r1"), ["table", "t1", "row", "r1", "activity"]);
    assert.deepEqual(tk.activity("t1", "r1", { cursor: "z" }).slice(0, 5), tk.activity("t1", "r1"));
  });

  test("every table-scoped key starts with ['table', id]", () => {
    const keys = [
      tk.table("t1"),
      tk.myAccess("t1"),
      tk.rows("t1"),
      tk.rows("t1", { s: "name" }),
      tk.facets("t1", "c"),
      tk.groups("t1", "c", { f: "x" }),
      tk.row("t1", "r1"),
      tk.views("t1"),
      tk.userState("t1"),
      tk.activity("t1", "r1"),
      tk.comments("t1", "r1", "comment"),
    ];
    for (const key of keys) assert.deepEqual(key.slice(0, 2), ["table", "t1"], JSON.stringify(key));
  });

  test("row-scoped keys share the row prefix", () => {
    const row = tk.row("t1", "r1");
    assert.deepEqual(tk.activity("t1", "r1").slice(0, row.length), row);
    assert.deepEqual(tk.comments("t1", "r1", "note").slice(0, row.length), row);
  });

  test("workspace-scoped keys start with ['ws', ws]", () => {
    const keys = [
      tk.modules("w1"),
      tk.members("w1"),
      tk.me("w1"),
      tk.roles("w1"),
      tk.myTasks("w1"),
      tk.myTasks("w1", { state: "open" }),
      tk.recentRuns("w1"),
      tk.recentRuns("w1", { limit: 20 }),
      tk.notifications("w1"),
      tk.search("w1", "app"),
    ];
    for (const key of keys) assert.deepEqual(key.slice(0, 2), ["ws", "w1"], JSON.stringify(key));
  });

  test("run keys share the run prefix", () => {
    assert.deepEqual(tk.run("u1"), ["run", "u1"]);
    assert.deepEqual(tk.available("u1").slice(0, 2), tk.run("u1"));
  });

  test("distinct kinds never collide", () => {
    const keys = [
      tk.modules("x"),
      tk.members("x"),
      tk.me("x"),
      tk.roles("x"),
      tk.myTasks("x"),
      tk.recentRuns("x"),
      tk.notifications("x"),
      tk.search("x", "q"),
      tk.table("x"),
      tk.myAccess("x"),
      tk.rows("x"),
      tk.facets("x", "c"),
      tk.groups("x", "c"),
      tk.row("x", "r"),
      tk.views("x"),
      tk.userState("x"),
      tk.activity("x", "r"),
      tk.comments("x", "r", "comment"),
      tk.comments("x", "r", "note"),
      tk.run("x"),
      tk.available("x"),
    ].map((k) => JSON.stringify(k));
    assert.equal(new Set(keys).size, keys.length);
  });

  test("keys are plain JSON-serialisable arrays", () => {
    const key = tk.rows("t1", { f: "abc", limit: 100 });
    assert.ok(Array.isArray(key));
    assert.deepEqual(JSON.parse(JSON.stringify(key)), key);
  });
});
