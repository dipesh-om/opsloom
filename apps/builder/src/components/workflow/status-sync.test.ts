import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO } from "@wb/types";
import { choiceColor, publishConfirmText, statusSync } from "./status-sync.ts";

const col = (values: string[], colors: Record<string, string> = {}) =>
  ({ options: { choices: values.map((value) => ({ value, label: value, ...(colors[value] ? { color: colors[value] } : {}) })) } }) as unknown as ColumnDTO;

describe("[builder-ui] status column sync", () => {
  test("reports states missing from the column options and stale options", () =>
    assert.deepEqual(statusSync([{ key: "start" }, { key: "review" }, { key: "done" }], col(["start", "done", "old"])), {
      inSync: false,
      missing: ["review"],
      extra: ["old"],
    }));

  test("standalone workflows are always in sync", () => assert.equal(statusSync([{ key: "start" }], null).inSync, true));

  test("a matching column is in sync, whatever the order", () =>
    assert.deepEqual(statusSync([{ key: "a" }, { key: "b" }], col(["b", "a"])), { inSync: true, missing: [], extra: [] }));

  test("a column with no choices is missing every state", () =>
    assert.deepEqual(statusSync([{ key: "a" }], { options: {} } as unknown as ColumnDTO), { inSync: false, missing: ["a"], extra: [] }));
});

describe("[builder-ui] status choice color", () => {
  test("a state takes its choice's color, else its own, else nothing", () => {
    assert.equal(choiceColor("a", "#111", col(["a"], { a: "#f00" })), "#f00");
    assert.equal(choiceColor("a", "#111", col(["a"])), "#111");
    assert.equal(choiceColor("a", "#111", null), "#111");
    assert.equal(choiceColor("a", "", null), undefined);
  });
});

describe("[builder-ui] publish confirmation text", () => {
  test("says which version new runs use", () => {
    assert.match(publishConfirmText(3, { inSync: true, missing: [], extra: [] }), /^New runs will use v3; runs already in progress stay on their version\.$/);
  });
  test("lists the options the status column will lose", () => {
    assert.match(publishConfirmText(2, { inSync: false, missing: ["a"], extra: ["old", "gone"] }), /will lose these options: old, gone\.$/);
  });
});
