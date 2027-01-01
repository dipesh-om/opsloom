import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { encodeFilters } from "@wb/types";
import type { FilterClause, UserTableState, ViewDTO } from "@wb/types";
import { isDirty, parseTableSearchParams, pruneForAccess, resolveInitialState, toTableSearchParams } from "./state.ts";
import type { TableViewState } from "./state.ts";
import { acc, cols } from "./fixtures.test-helpers.ts";

const userId = "u-me";
const okClause: FilterClause = { column: "stage", op: "in", value: ["a"] };
const U = { filters: [okClause], sorts: [{ column: "amount", dir: "asc" as const }], search: "apple", viewId: null };
const S: UserTableState = {
  tableId: "t1",
  userId,
  filters: [{ column: "amount", op: "gt", value: 5 }],
  sort: { column: "due", dir: "desc" },
  sorts: [{ column: "due", dir: "desc" }],
  search: null,
  columns: [{ key: "stage", position: 0 }],
  groupBy: "stage",
  viewId: null,
  updatedAt: "2026-09-27T00:00:00Z",
};
const pick = (s: UserTableState): TableViewState => ({
  filters: s.filters,
  sorts: s.sorts,
  search: s.search,
  viewId: s.viewId,
  groupBy: s.groupBy,
});

function view(id: string, extra: Partial<ViewDTO>): ViewDTO {
  return {
    id,
    tableId: "t1",
    name: id,
    scope: "shared",
    ownerId: null,
    isDefault: false,
    filters: [],
    sort: null,
    sorts: [],
    search: null,
    columns: [],
    groupBy: null,
    ...extra,
  };
}
const sharedDefault = view("v-shared", { scope: "shared", isDefault: true, filters: [{ column: "paid", op: "is_true" }] });
const myDefault = view("v-mine", {
  scope: "personal",
  ownerId: userId,
  isDefault: true,
  filters: [{ column: "stage", op: "in", value: ["b"] }],
  sort: { column: "due", dir: "asc" },
  sorts: [{ column: "due", dir: "asc" }],
  search: "acme",
  groupBy: "stage",
});
const theirDefault = view("v-theirs", { scope: "personal", ownerId: "u-other", isDefault: true, filters: [{ column: "notes", op: "is_empty" }] });

describe("[ops-ui] table state URL codec", () => {
  test("round-trips f, s, q, v and keeps other params", () => {
    const st = { filters: [{ column: "vendor", op: "in" as const, value: ["0192…"] }], sorts: [{ column: "amount", dir: "asc" as const }], search: "apple", viewId: "v1", groupBy: null };
    const sp = toTableSearchParams(st, new URLSearchParams("tab=x"));
    assert.equal(sp.get("s"), "amount:asc");
    assert.equal(sp.get("tab"), "x");
    const { groupBy: _g, ...rest } = st;
    assert.deepEqual(parseTableSearchParams(sp)!.state, rest);
    assert.deepEqual(parseTableSearchParams(sp)!.warnings, []);
  });

  test("no f/s/q/v → null; bad f → empty filters with a warning", () => {
    assert.equal(parseTableSearchParams(new URLSearchParams("tab=x")), null);
    assert.deepEqual(parseTableSearchParams(new URLSearchParams("f=%%%")), {
      state: { filters: [], sorts: [], search: null, viewId: null },
      warnings: ["bad_filters"],
    });
  });

  test("malformed s → sort null with a bad_sort warning; other parts still parse", () => {
    const sp = new URLSearchParams(`s=amount:sideways&f=${encodeFilters([okClause])}`);
    assert.deepEqual(parseTableSearchParams(sp), {
      state: { filters: [okClause], sorts: [], search: null, viewId: null },
      warnings: ["bad_sort"],
    });
  });

  test("empty parts are omitted from the URL and stale f/s/q/v are removed", () => {
    const sp = toTableSearchParams(
      { filters: [], sorts: [], search: "", viewId: null, groupBy: null },
      new URLSearchParams("f=abc&s=x:asc&q=old&v=v9&tab=x"),
    );
    assert.equal(sp.toString(), "tab=x");
    assert.equal(parseTableSearchParams(sp), null);
  });

  test("groupBy is never written to the URL", () => {
    const sp = toTableSearchParams({ filters: [], sorts: [], search: null, viewId: null, groupBy: "stage" });
    assert.equal(sp.toString(), "");
  });

  test("does not mutate the keep params", () => {
    const keep = new URLSearchParams("tab=x");
    toTableSearchParams({ ...U, groupBy: null }, keep);
    assert.equal(keep.toString(), "tab=x");
  });

  test("empty q parses to null search", () => {
    assert.deepEqual(parseTableSearchParams(new URLSearchParams("q="))!.state.search, null);
  });
});

describe("[ops-ui] initial state precedence", () => {
  test("a link with a view and a sort (s) makes the URL parts the whole state: the view's filters are NOT kept", () => {
    const url = { filters: [], sorts: [{ column: "amount", dir: "desc" as const }], search: "zed", viewId: "v-mine" };
    const r = resolveInitialState({ url, userState: null, views: [myDefault], userId });
    assert.deepEqual(r.state.filters, []);
    assert.deepEqual(r.state.sorts, url.sorts);
    assert.equal(r.state.search, "zed");
    assert.equal(r.state.viewId, "v-mine");
  });

  // OPS-VIEW-PLUS-SEARCH-LINK-DROPS-VIEW-FILTER: ?v=<view>&q=<text> (no f, no s) is "this view, searched", not "no filters, searched".
  test("a link with a view and only a search keeps the view's filters and sort and adds the search", () => {
    const url = { filters: [], sorts: [], search: "zed", viewId: "v-mine" };
    const r = resolveInitialState({ url, userState: null, views: [myDefault], userId });
    assert.deepEqual(r.state.filters, myDefault.filters);
    assert.deepEqual(r.state.sorts, myDefault.sorts);
    assert.equal(r.state.search, "zed");
    assert.equal(r.state.viewId, "v-mine");
    assert.equal(r.state.groupBy, "stage");
  });
  test("URL wins over user state", () => assert.equal(resolveInitialState({ url: U, userState: S, views: [], userId }).source, "url"));

  test("URL state takes groupBy from user state, never from the URL", () => {
    const r = resolveInitialState({ url: U, userState: S, views: [], userId });
    assert.deepEqual(r.state, { ...U, groupBy: "stage" });
  });

  test("user state when the URL has none", () =>
    assert.deepEqual(resolveInitialState({ url: null, userState: S, views: [myDefault], userId }), { state: pick(S), source: "user_state" }));

  test("personal default beats shared default; empty otherwise", () => {
    assert.equal(resolveInitialState({ url: null, userState: null, views: [sharedDefault, myDefault], userId }).state.viewId, myDefault.id);
    assert.equal(resolveInitialState({ url: null, userState: null, views: [], userId }).source, "empty");
    assert.deepEqual(resolveInitialState({ url: null, userState: null, views: [], userId }).state, {
      filters: [],
      sorts: [],
      search: null,
      viewId: null,
      groupBy: null,
    });
  });

  test("personal default expands to the view's parts including groupBy", () =>
    assert.deepEqual(resolveInitialState({ url: null, userState: null, views: [sharedDefault, myDefault], userId }), {
      state: { filters: myDefault.filters, sorts: myDefault.sorts, search: myDefault.search, viewId: myDefault.id, groupBy: "stage" },
      source: "default_view",
    }));

  test("shared default is used when there is no personal default", () => {
    const r = resolveInitialState({ url: null, userState: null, views: [sharedDefault], userId });
    assert.equal(r.source, "default_view");
    assert.equal(r.state.viewId, sharedDefault.id);
    assert.deepEqual(r.state.filters, sharedDefault.filters);
  });

  test("an unknown user (me failed to load) still gets the personal default", () => {
    assert.equal(resolveInitialState({ url: null, userState: null, views: [sharedDefault, myDefault], userId: "" }).state.viewId, myDefault.id);
  });

  test("another user's personal default is ignored", () => {
    assert.equal(resolveInitialState({ url: null, userState: null, views: [theirDefault, sharedDefault], userId }).state.viewId, sharedDefault.id);
    assert.equal(resolveInitialState({ url: null, userState: null, views: [theirDefault], userId }).source, "empty");
  });

  test("v= alone expands to the view", () =>
    assert.deepEqual(
      resolveInitialState({ url: { filters: [], sorts: [], search: null, viewId: myDefault.id }, userState: null, views: [myDefault], userId }).state.filters,
      myDefault.filters,
    ));

  test("v= alone takes sort, search and groupBy from the view (user state ignored)", () =>
    assert.deepEqual(resolveInitialState({ url: { filters: [], sorts: [], search: null, viewId: myDefault.id }, userState: S, views: [myDefault], userId }), {
      state: { filters: myDefault.filters, sorts: myDefault.sorts, search: "acme", viewId: myDefault.id, groupBy: "stage" },
      source: "url",
    }));

  test("v= plus explicit parts: the URL parts are the state, groupBy comes from the view", () => {
    const url = { filters: [okClause], sorts: [], search: null, viewId: myDefault.id };
    assert.deepEqual(resolveInitialState({ url, userState: S, views: [myDefault], userId }), {
      state: { filters: [okClause], sorts: [], search: null, viewId: myDefault.id, groupBy: "stage" },
      source: "url",
    });
  });

  test("v= naming an unknown view: explicit URL parts are kept with viewId null", () => {
    const url = { filters: [okClause], sorts: [], search: null, viewId: "v-gone" };
    assert.deepEqual(resolveInitialState({ url, userState: S, views: [myDefault], userId }), {
      state: { filters: [okClause], sorts: [], search: null, viewId: null, groupBy: "stage" },
      source: "url",
    });
  });

  test("v= alone naming an unknown view falls through to the next source", () => {
    const url = { filters: [], sorts: [], search: null, viewId: "v-gone" };
    assert.equal(resolveInitialState({ url, userState: S, views: [], userId }).source, "user_state");
    assert.equal(resolveInitialState({ url, userState: null, views: [sharedDefault], userId }).state.viewId, sharedDefault.id);
  });

  test("pruneForAccess drops hidden and unknown columns and counts them", () =>
    assert.deepEqual(
      pruneForAccess(
        { ...U, groupBy: null, filters: [okClause, { column: "notes", op: "is_empty" }, { column: "gone", op: "is_empty" }] },
        cols,
        { ...acc, columns: { notes: "hidden" } },
      ).removed,
      2,
    ));

  test("pruneForAccess keeps the surviving clauses in order and drops deleted columns", () => {
    const r = pruneForAccess(
      { ...U, groupBy: null, filters: [{ column: "old", op: "is_empty" }, okClause, { column: "amount", op: "gt", value: 1 }] },
      cols,
      acc,
    );
    assert.equal(r.removed, 1);
    assert.deepEqual(r.state.filters, [okClause, { column: "amount", op: "gt", value: 1 }]);
    assert.deepEqual(r.state.sorts, U.sorts);
  });

  test("pruneForAccess drops a sort on a hidden or deleted column and counts it", () => {
    const hidden = pruneForAccess({ ...U, groupBy: null }, cols, { ...acc, columns: { amount: "hidden" } });
    assert.deepEqual(hidden.state.sorts, []);
    assert.equal(hidden.removed, 1);
    const deleted = pruneForAccess({ ...U, groupBy: null, sorts: [{ column: "old", dir: "desc" }] }, cols, acc);
    assert.deepEqual(deleted.state.sorts, []);
    assert.equal(deleted.removed, 1);
  });

  test("pruneForAccess clears groupBy on a hidden column without counting it", () => {
    const r = pruneForAccess({ ...U, groupBy: "notes" }, cols, { ...acc, columns: { notes: "hidden" } });
    assert.equal(r.state.groupBy, null);
    assert.equal(r.removed, 0);
  });

  test("pruneForAccess keeps read columns and returns the same content when nothing is removed", () => {
    const st = { ...U, groupBy: "stage" };
    const r = pruneForAccess(st, cols, { ...acc, columns: { stage: "read", amount: "read" } });
    assert.deepEqual(r, { state: st, removed: 0 });
  });
});

describe("[ops-ui] isDirty", () => {
  const clean: TableViewState = { filters: myDefault.filters, sorts: myDefault.sorts, search: "acme", viewId: myDefault.id, groupBy: "stage" };

  test("false when the state matches the view", () => assert.equal(isDirty(clean, myDefault), false));
  test("true when filters, sort, search or groupBy differ", () => {
    assert.equal(isDirty({ ...clean, filters: [] }, myDefault), true);
    assert.equal(isDirty({ ...clean, sorts: [{ column: "due", dir: "desc" }] }, myDefault), true);
    assert.equal(isDirty({ ...clean, search: null }, myDefault), true);
    assert.equal(isDirty({ ...clean, groupBy: null }, myDefault), true);
  });
  test("no view: dirty only when something is set; empty search counts as none", () => {
    assert.equal(isDirty({ filters: [], sorts: [], search: null, viewId: null, groupBy: null }, null), false);
    assert.equal(isDirty({ filters: [], sorts: [], search: "", viewId: null, groupBy: null }, null), false);
    assert.equal(isDirty({ filters: [okClause], sorts: [], search: null, viewId: null, groupBy: null }, null), true);
  });
  test("equal values in a different key order are not dirty", () =>
    assert.equal(isDirty({ ...clean, filters: [{ value: ["b"], op: "in", column: "stage" }] }, myDefault), false));
});

describe("[ops-ui] sort lists and OR-groups in the state", () => {
  const three = [
    { column: "stage", dir: "asc" as const },
    { column: "amount", dir: "desc" as const },
    { column: "due", dir: "asc" as const },
  ];
  const group = { any: [{ column: "stage", op: "in" as const, value: ["a"] }, { column: "notes", op: "is_empty" as const }] };
  const base: TableViewState = { filters: [], sorts: [], search: null, viewId: null, groupBy: null };

  test("[ops-ui] s round-trips a 3-key list", () => {
    const sp = toTableSearchParams({ ...base, sorts: three });
    assert.equal(sp.get("s"), "stage:asc,amount:desc,due:asc");
    assert.deepEqual(parseTableSearchParams(sp)!.state.sorts, three);
  });

  test("an invalid s list (4 keys, repeated column) is a bad_sort warning", () => {
    for (const s of ["a:asc,b:asc,c:asc,d:asc", "a:asc,a:desc"]) {
      const r = parseTableSearchParams(new URLSearchParams({ s }))!;
      assert.deepEqual(r.state.sorts, []);
      assert.deepEqual(r.warnings, ["bad_sort"]);
    }
  });

  test("an OR-group in f round-trips through the URL", () => {
    const sp = toTableSearchParams({ ...base, filters: [okClause, group] });
    const r = parseTableSearchParams(sp)!;
    assert.deepEqual(r.state.filters, [okClause, group]);
    assert.deepEqual(r.warnings, []);
  });

  test("a stored view's groups and sorts reach the state", () => {
    const v = view("v-g", { filters: [group], sort: three[0], sorts: three });
    const r = resolveInitialState({ url: null, userState: null, views: [{ ...v, isDefault: true }], userId });
    assert.deepEqual(r.state.filters, [group]);
    assert.deepEqual(r.state.sorts, three);
  });

  test("[ops-ui] pruneForAccess drops a whole group with a hidden member", () => {
    const r = pruneForAccess({ ...base, filters: [okClause, group] }, cols, { ...acc, columns: { notes: "hidden" } });
    assert.deepEqual(r.state.filters, [okClause]);
    assert.equal(r.removed, 2); // the group's members
  });

  test("pruneForAccess keeps a group whose members are all usable, and drops only the hidden sort keys", () => {
    const r = pruneForAccess({ ...base, filters: [group], sorts: three }, cols, { ...acc, columns: { amount: "hidden" } });
    assert.deepEqual(r.state.filters, [group]);
    assert.deepEqual(r.state.sorts, [three[0], three[2]]);
    assert.equal(r.removed, 1);
  });

  test("[ops-ui] isDirty sees a direction flip on key 2", () => {
    const v = view("v-s", { sort: three[0], sorts: three });
    const st: TableViewState = { ...base, sorts: three, viewId: "v-s" };
    assert.equal(isDirty(st, v), false);
    assert.equal(isDirty({ ...st, sorts: [three[0], { column: "amount", dir: "asc" }, three[2]] }, v), true);
    assert.equal(isDirty({ ...st, sorts: [three[1], three[0], three[2]] }, v), true); // reorder
    assert.equal(isDirty({ ...st, sorts: three.slice(0, 2) }, v), true);
  });

  test("isDirty sees an edit inside a group and keeps member order as authored", () => {
    const v = view("v-f", { filters: [group] });
    const st: TableViewState = { ...base, filters: [group], viewId: "v-f" };
    assert.equal(isDirty(st, v), false);
    assert.equal(isDirty({ ...st, filters: [{ any: [group.any[1], group.any[0]] }] }, v), true);
    assert.equal(isDirty({ ...st, filters: [{ any: [group.any[0], { column: "notes", op: "is_not_empty" }] }] }, v), true);
  });
});
