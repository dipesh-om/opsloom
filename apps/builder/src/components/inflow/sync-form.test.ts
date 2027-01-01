import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InferSchemaRequestSchema, InflowSyncInputSchema, InflowSyncSchema, PlatformHttpError, type ColumnDTO, type InflowSync, type TypeSchema } from "@wb/types";
import {
  draftFromSync,
  draftIssues,
  diffSync,
  draftKey,
  inputOfSync,
  emptyDraft,
  hasUnsupportedFilterOps,
  inferRequestFrom,
  paramsOf,
  refusalOf,
  restFormFrom,
  restParamsFrom,
  resetsCursor,
  syncInputFrom,
  withConnection,
  withMode,
  withStream,
  withTrigger,
  type SyncDraft,
} from "./sync-form.ts";

const col = (key: string, type: ColumnDTO["type"] = "text", extra: Partial<ColumnDTO> = {}): ColumnDTO => ({
  id: `c_${key}`,
  tableId: "t1",
  key,
  label: key,
  type,
  position: 0,
  required: false,
  unique: false,
  defaultValue: null,
  options: {},
  rules: {},
  width: null,
  hidden: false,
  isSystem: false,
  linkTableId: null,
  linkOnDelete: null,
  statusWorkflowId: null,
  deletedAt: null,
  indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false,
  ...extra,
});
const text: TypeSchema = { type: "string", "x-wb-type": "text" };
const columns = [col("external_id", "text", { unique: true }), col("name"), col("amount", "number")];

const base = (over: Partial<SyncDraft> = {}): SyncDraft => ({
  ...emptyDraft(),
  name: "Vendors",
  connectionId: "conn1",
  stream: "endpoint",
  params: { path: "/items" },
  trigger: "schedule",
  scheduleCron: "*/15 * * * *",
  mapping: [
    { uid: 1, source: "$.id", columnId: "c_external_id" },
    { uid: 2, source: "$.name", columnId: "c_name" },
  ],
  upsertKeyColumnId: "c_external_id",
  mode: "incremental",
  cursorField: "updated_at",
  ...over,
});
const ok = (d: SyncDraft, recordSchema: TypeSchema | null = null) => {
  const r = syncInputFrom(d, { columns, recordSchema });
  assert.ok(r.ok, JSON.stringify(r.ok ? {} : r.errors));
  const parsed = InflowSyncInputSchema.safeParse(r.value);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
  return r.value;
};
const errs = (d: SyncDraft, recordSchema: TypeSchema | null = null) => {
  const r = syncInputFrom(d, { columns, recordSchema });
  assert.equal(r.ok, false);
  return r.ok ? {} : r.errors;
};

describe("[builder-ui] sync form: building InflowSyncInput", () => {
  test("a complete scheduled incremental sync is a schema-valid InflowSyncInput", () => {
    const v = ok(base());
    assert.equal(v.scheduleCron, "*/15 * * * *");
    assert.equal(v.mapping.length, 2);
    assert.equal(v.upsertKeyColumnId, "c_external_id");
    assert.equal(v.mode, "incremental");
    assert.equal(v.cursorField, "updated_at");
    assert.deepEqual(v.mapping[0], { source: "$.id", columnId: "c_external_id" });
    assert.equal("uid" in v.mapping[0]!, false);
  });
  test("the cron is sent trimmed and single-spaced", () => assert.equal(ok(base({ scheduleCron: "  */15   * * * * " })).scheduleCron, "*/15 * * * *"));
  test("a manual or webhook sync sends no cron, even if one was typed earlier", () => {
    assert.equal(ok(base({ trigger: "manual", mode: "full", cursorField: "" })).scheduleCron, null);
    assert.equal(ok(base({ trigger: "webhook", mode: "incremental", cursorField: "" })).scheduleCron, null);
  });
  test("required fields", () => {
    const e = errs(base({ name: "  ", connectionId: null, stream: "" }));
    assert.ok(e.name && e.connectionId && e.stream);
  });
  test("a scheduled sync needs a valid cron", () => {
    assert.ok(errs(base({ scheduleCron: "" })).scheduleCron);
    assert.ok(errs(base({ scheduleCron: "61 * * * *" })).scheduleCron);
    assert.ok(errs(base({ scheduleCron: "* * *" })).scheduleCron);
  });
  test("an incremental sync needs a cursor field, except a webhook sync", () => {
    assert.ok(errs(base({ cursorField: " " })).cursorField);
    ok(base({ trigger: "webhook", cursorField: "" }));
  });
  test("a webhook sync must be incremental and keep rows", () => {
    assert.ok(errs(base({ trigger: "webhook", mode: "full", cursorField: "" })).mode);
    assert.ok(errs(base({ trigger: "webhook", onDelete: "mark", cursorField: "" })).onDelete);
  });
  test("only a full sync can mark or delete missing rows", () => {
    assert.ok(errs(base({ onDelete: "mark" })).onDelete);
    assert.equal(ok(base({ mode: "full", cursorField: "", onDelete: "delete" })).onDelete, "delete");
  });
  test("the upsert key must be one of the mapped columns", () => {
    assert.ok(errs(base({ upsertKeyColumnId: "c_amount" })).upsertKeyColumnId);
    assert.ok(errs(base({ upsertKeyColumnId: "gone" })).upsertKeyColumnId);
    assert.equal(ok(base({ upsertKeyColumnId: null })).upsertKeyColumnId, null);
  });
  test("an unfinished mapping row is refused and named by its uid", () => {
    const e = errs(base({ mapping: [{ uid: 7, source: "", columnId: "c_name" }, { uid: 8, source: "$.x", columnId: "" }, { uid: 9, source: "x", columnId: "c_amount" }], upsertKeyColumnId: null }));
    assert.ok(e["mapping:7"] && e["mapping:8"] && e["mapping:9"]);
  });
  test("a client type problem in the mapping refuses the save (the server would refuse a manifest-typed one)", () => {
    const rec: TypeSchema = { type: "object", "x-wb-type": "object", properties: { id: text, name: text, amount: text }, required: ["id", "name", "amount"] };
    const e = errs(base({ mapping: [{ uid: 1, source: "$.id", columnId: "c_external_id" }, { uid: 2, source: "$.amount", columnId: "c_amount" }] }), rec);
    assert.ok(e["mapping:2"]);
    assert.equal(e["mapping:1"], undefined);
  });
  test("a mapping with a transform keeps the FunctionRef untouched (bindings and pinned version)", () => {
    const transform = { functionId: "f1", versionId: "v9", bindings: [{ name: "b", kind: "query", table: "vendors", limit: 5 }] } as never;
    const v = ok(base({ mapping: [{ uid: 1, source: "$.id", columnId: "c_external_id", transform }], upsertKeyColumnId: null }));
    assert.deepEqual(v.mapping[0]!.transform, transform);
  });
  test("filters are sent as they are (JSON types preserved) and an unsupported operator is refused", () => {
    const filters = { and: [{ "==": [{ var: "active" }, true] }, { ">": [{ var: "n" }, 3] }] };
    assert.deepEqual(ok(base({ filters })).filters, filters);
    assert.ok(errs(base({ filters: { log: [{ var: "a" }] } })).filters);
    assert.ok(errs(base({ filters: { frobnicate: { var: "a" } } })).filters);
  });
  test("hasUnsupportedFilterOps mirrors the server allow-list, nested", () => {
    assert.equal(hasUnsupportedFilterOps(null), null);
    assert.equal(hasUnsupportedFilterOps({ "==": [{ var: "a" }, 1] }), null);
    assert.equal(hasUnsupportedFilterOps({ and: [{ "!!": { var: "a" } }, { "!": { var: "b" } }, { in: ["x", { var: "c" }] }] }), null);
    assert.equal(hasUnsupportedFilterOps({ and: [{ or: [{ frobnicate: { var: "a" } }] }] }), "frobnicate");
    // the new evaluator's operators are in the server's superset (Track R Task 53)
    assert.equal(hasUnsupportedFilterOps({ ">": [{ length: { var: "a" } }, 2] }), null);
    assert.equal(hasUnsupportedFilterOps({ "var.prototype": 1 }), "var.prototype");
    assert.equal(hasUnsupportedFilterOps(true), null);
  });
  test("params JSON text is parsed, preserving numbers, booleans and nesting", () => {
    const v = ok(base({ paramsText: '{"path":"/x","pageSize":50,"flag":true,"nested":{"a":[1,null]}}' }));
    assert.deepEqual(v.params, { path: "/x", pageSize: 50, flag: true, nested: { a: [1, null] } });
  });
  test("params JSON that is not an object is refused", () => {
    for (const t of ["[1]", "3", "null", "{oops"]) assert.ok(errs(base({ paramsText: t })).params, t);
  });
  test("a REST sync's params must have a path starting with a slash (the connector refuses it before any request)", () => {
    const r = syncInputFrom(base({ params: {} }), { columns, recordSchema: null, connectorKey: "rest" });
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.errors.params);
    assert.ok(syncInputFrom(base({ params: { path: "/items" } }), { columns, recordSchema: null, connectorKey: "rest" }).ok);
    assert.ok(syncInputFrom(base({ params: {} }), { columns, recordSchema: null, connectorKey: "webhook" }).ok);
  });
});

describe("[builder-ui] sync form: draft from a saved sync and back", () => {
  const sync: InflowSync = {
    id: "s1",
    tableId: "t1",
    connectionId: "conn1",
    name: "Nightly",
    stream: "endpoint",
    params: { path: "/items", pageSize: 25, body: { q: [1, true, null] } },
    filters: { "==": [{ var: "a" }, 1] },
    trigger: "schedule",
    scheduleCron: "0 2 * * *",
    mapping: [{ source: "$.id", columnId: "c_external_id" }, { source: "$.name", columnId: "c_name", transform: { functionId: "f", versionId: "v1", bindings: [] } }],
    upsertKeyColumnId: "c_external_id",
    mode: "full",
    cursorField: null,
    cursorValue: "abc",
    onDelete: "mark",
    enabled: false,
    webhookUrl: null,
  };
  test("an unedited saved sync builds exactly the input it came from", () => {
    assert.ok(InflowSyncSchema.safeParse(sync).success);
    const expected = { connectionId: sync.connectionId, name: sync.name, stream: sync.stream, params: sync.params, filters: sync.filters, trigger: sync.trigger, scheduleCron: sync.scheduleCron, mapping: sync.mapping, upsertKeyColumnId: sync.upsertKeyColumnId, mode: sync.mode, cursorField: sync.cursorField, onDelete: sync.onDelete, enabled: sync.enabled, asOf: null };
    assert.deepEqual(ok(draftFromSync(sync)), expected);
  });
  test("a mapping's matchBy survives opening the saved sync and saving it again", () => {
    const withMatch: InflowSync = { ...sync, mapping: [{ source: "$.id", columnId: "c_external_id", matchBy: { columnId: "c_reference" } }, sync.mapping[1]!] };
    const d = draftFromSync(withMatch);
    assert.deepEqual(d.mapping[0]!.matchBy, { columnId: "c_reference" });
    assert.deepEqual(ok(d).mapping, withMatch.mapping);
    const cleared = { ...d, mapping: d.mapping.map((r, i) => (i === 0 ? { uid: r.uid, source: r.source, columnId: r.columnId } : r)) };
    assert.equal("matchBy" in ok(cleared).mapping[0]!, false);
  });
  test("draftFromSync gives each mapping row its own uid", () => {
    const d = draftFromSync(sync);
    assert.equal(new Set(d.mapping.map((m) => m.uid)).size, 2);
    assert.equal(d.enabled, false);
  });
  test("a saved sync with a null connection stays null-connection in the draft (the form then asks for one)", () => {
    const d = draftFromSync({ ...sync, connectionId: null });
    assert.equal(d.connectionId, null);
    assert.ok(errs(d).connectionId);
  });
});

describe("[builder-ui] sync form: REST form in the draft and dirty detection", () => {
  const rest = { columns, recordSchema: null, connectorKey: "rest" };
  test("a REST form in the draft builds the params (other keys kept); an invalid form is an error on params", () => {
    const original = { path: "/items", body: { q: [1, null] } };
    const form = restFormFrom(original)!;
    const good = syncInputFrom(base({ params: original, restForm: { ...form, path: "/v2/items", pageSize: "20" } }), rest);
    assert.ok(good.ok);
    assert.deepEqual(good.ok && good.value.params, { path: "/v2/items", pageSize: 20, body: { q: [1, null] } });
    const bad = syncInputFrom(base({ params: original, restForm: { ...form, path: "" } }), rest);
    assert.ok(!bad.ok && bad.errors.params);
  });
  test("draftKey: an untouched draft equals the saved sync's draft; editing a field and editing it back are the same", () => {
    const row = { id: "s", tableId: "t", connectionId: "c", name: "n", stream: "endpoint", params: { path: "/a" }, filters: null, trigger: "manual", scheduleCron: null, mapping: [{ source: "$.id", columnId: "c_name" }], upsertKeyColumnId: null, mode: "full", cursorField: null, cursorValue: null, onDelete: "keep", enabled: true, webhookUrl: null } as InflowSync;
    const saved = draftFromSync(row);
    const k = draftKey(saved);
    assert.equal(draftKey(draftFromSync(row)), k, "row uids do not matter");
    const form = restFormFrom({ path: "/a" })!;
    assert.equal(draftKey({ ...saved, restForm: form }), k, "an unedited form is not a change");
    assert.notEqual(draftKey({ ...saved, restForm: { ...form, path: "/b" } }), k);
    assert.equal(draftKey({ ...saved, paramsText: '{ "path": "/a" }' }), k, "JSON text that says the same is not a change");
    assert.notEqual(draftKey({ ...saved, paramsText: "{oops" }), k);
    assert.notEqual(draftKey({ ...saved, name: "x" }), k);
    assert.notEqual(draftKey({ ...saved, mapping: [...saved.mapping, { uid: 99, source: "", columnId: "" }] }), k);
  });
});

describe("[builder-ui] sync form: dependent fields", () => {
  test("withTrigger webhook forces incremental + keep and clears the schedule; manual clears the schedule", () => {
    const w = withTrigger(base({ mode: "full", onDelete: "delete" }), "webhook");
    assert.deepEqual([w.trigger, w.mode, w.onDelete, w.scheduleCron], ["webhook", "incremental", "keep", ""]);
    assert.equal(withTrigger(base(), "manual").scheduleCron, "");
  });
  test("withMode incremental resets on-delete to keep; full keeps the typed cursor field for a round trip", () => {
    assert.equal(withMode(base({ mode: "full", onDelete: "mark", cursorField: "" }), "incremental").onDelete, "keep");
    assert.equal(withMode(base({ cursorField: "updated_at" }), "full").cursorField, "updated_at");
  });
  test("withConnection resets the stream and params; the same connection keeps them", () => {
    const streams = [{ key: "endpoint", params: undefined }];
    const d = withConnection(base({ paramsText: "{}" }), "conn2", streams as never);
    assert.deepEqual([d.connectionId, d.stream, d.params, d.paramsText], ["conn2", "endpoint", {}, null]);
    assert.equal(withConnection(base(), "conn1", streams as never).params.path, "/items");
  });
  test("withStream takes the stream's default params", () => {
    const d = withStream(base(), { key: "other", params: { a: 1 } } as never);
    assert.deepEqual([d.stream, d.params], ["other", { a: 1 }]);
  });
  test("resetsCursor: the fields the server resets the cursor on", () => {
    const a = ok(base());
    assert.equal(resetsCursor(a, a), false);
    const renamed = { ...a, name: "x", scheduleCron: "0 * * * *", enabled: false };
    assert.equal(resetsCursor(a, renamed), false);
    for (const change of [{ mode: "full" as const }, { stream: "s2" }, { connectionId: "c2" }, { cursorField: "id" }, { params: { path: "/y" } }]) {
      assert.equal(resetsCursor(a, { ...a, ...change }), true, JSON.stringify(change));
    }
  });
  test("draftIssues lists what stops a save, in one line each", () => {
    assert.ok(draftIssues(base({ name: "" }), { columns, recordSchema: null }).length > 0);
    assert.deepEqual(draftIssues(base(), { columns, recordSchema: null }), []);
  });
});

describe("[builder-ui] sync form: REST params", () => {
  test("a plain REST params object round-trips through the form, keeping unknown keys as they are", () => {
    const p = { path: "/items", method: "GET", recordPath: "$.data", pageSize: 50, pagination: { kind: "page", param: "page", sizeParam: "size" }, query: { since: "{{cursor}}" }, body: { q: [1, null, true] } };
    const f = restFormFrom(p)!;
    assert.ok(f);
    const r = restParamsFrom(f, p);
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.value, p);
  });
  test("empty optional fields are left out", () => {
    const r = restParamsFrom({ ...restFormFrom({ path: "/x" })!, recordPath: "", pageSize: "", paginationKind: "" }, { path: "/x" });
    assert.deepEqual(r.ok && r.value, { path: "/x" });
  });
  test("validates what the connector validates: path, method, recordPath, pageSize, pagination, query keys", () => {
    const f = restFormFrom({ path: "/x" })!;
    const bad = (over: object) => {
      const r = restParamsFrom({ ...f, ...over }, {});
      assert.equal(r.ok, false, JSON.stringify(over));
      return r.ok ? {} : r.errors;
    };
    assert.ok(bad({ path: "items" }).path);
    assert.ok(bad({ path: "" }).path);
    assert.ok(bad({ recordPath: "data" }).recordPath);
    assert.ok(bad({ recordPath: "$.a[0]" }).recordPath);
    assert.ok(bad({ pageSize: "0" }).pageSize);
    assert.ok(bad({ pageSize: "1001" }).pageSize);
    assert.ok(bad({ pageSize: "2.5" }).pageSize);
    assert.ok(bad({ query: [{ uid: 1, key: "a", value: "1" }, { uid: 2, key: "a", value: "2" }] }).query);
  });
  test("a query row with no key is dropped; values stay strings", () => {
    const f = restFormFrom({ path: "/x" })!;
    const r = restParamsFrom({ ...f, query: [{ uid: 1, key: "", value: "z" }, { uid: 2, key: "n", value: "5" }] }, {});
    assert.deepEqual(r.ok && r.value, { path: "/x", query: { n: "5" } });
  });
  test("params the form cannot represent are refused by restFormFrom, so the JSON editor is used", () => {
    assert.equal(restFormFrom({ path: "/x", query: { a: 1 } }), null);
    assert.equal(restFormFrom({ path: 5 }), null);
    assert.equal(restFormFrom({ path: "/x", method: "PUT" }), null);
    assert.equal(restFormFrom({ path: "/x", pagination: { kind: "weird" } }), null);
    assert.equal(restFormFrom({ path: "/x", pageSize: "5" }), null);
  });
  test("restFormFrom({}) gives an empty form (path missing, so it fails validation until filled)", () => {
    const f = restFormFrom({})!;
    assert.equal(f.path, "");
    assert.equal(restParamsFrom(f, {}).ok, false);
  });
});

describe("[builder-ui] sync form: what a refused save says", () => {
  test("type_mismatch issues land on their mapping row by exact path; others stay general", () => {
    const e = new PlatformHttpError(422, "type_mismatch", "m", {
      boundary: "inflow.mapping",
      issues: [
        { path: "mapping[1]", expected: "number", message: "Expected number" },
        { path: "mapping[1].x", expected: "number", message: "nested" },
        { path: "other.mapping[0]", expected: "", message: "not a row" },
      ],
    });
    const r = refusalOf(e);
    assert.deepEqual(r.rowMessages[1], ["Expected number", "nested"]);
    assert.equal(r.rowMessages[0], undefined);
    assert.deepEqual(r.general, ["not a row"]);
  });
  test("invalid_definition problems on a transform go to the row", () => {
    const e = new PlatformHttpError(422, "invalid_definition", "m", { problems: [{ path: "mapping[0].transform", message: "Function not published" }, { path: "elsewhere", message: "z" }] });
    const r = refusalOf(e);
    assert.deepEqual(r.rowMessages[0], ["Function not published"]);
    assert.deepEqual(r.general, ["z"]);
  });
  test("invalid_config with a field names that field, with the server's sentence", () => {
    const r = refusalOf(new PlatformHttpError(422, "invalid_config", "A scheduled sync needs a scheduleCron.", { field: "scheduleCron" }));
    assert.match(r.fields.scheduleCron!, /scheduled sync needs/);
  });
  test("upsert_key_not_ready is shown at the upsert key field, naming the column", () => {
    const r = refusalOf(new PlatformHttpError(409, "upsert_key_not_ready", "m", { columnKey: "external_id", unique: false, indexStatus: null }));
    assert.match(r.fields.upsertKeyColumnId!, /external_id/);
  });
  test("other codes and non-platform errors give a title only", () => {
    assert.equal(refusalOf(new PlatformHttpError(409, "sync_running", "m")).title, "A sync is already running");
    assert.equal(refusalOf(new Error("boom")).title, "Something went wrong");
    assert.deepEqual(refusalOf(new Error("boom")).fields, {});
  });
  test("isRefused: validation and conflict answers are refusals, a network or server failure is not", () => {
    assert.equal(refusalOf(new PlatformHttpError(422, "type_mismatch", "m")).refused, true);
    assert.equal(refusalOf(new PlatformHttpError(409, "sync_running", "m")).refused, true);
    assert.equal(refusalOf(new PlatformHttpError(500, "internal", "m")).refused, false);
    assert.equal(refusalOf(new Error("network")).refused, false);
  });
});

describe("[builder-ui] sync form: schema inference request", () => {
  test("the request is connection + stream + params, and parses as an InferSchemaRequest", () => {
    const r = inferRequestFrom(base(), "rest");
    assert.ok(r);
    assert.deepEqual(r, { connectionId: "conn1", stream: "endpoint", params: { path: "/items" } });
    assert.ok(InferSchemaRequestSchema.safeParse(r).success);
  });
  test("no request without a connection, a stream, or usable params", () => {
    assert.equal(inferRequestFrom(base({ connectionId: null }), "rest"), null);
    assert.equal(inferRequestFrom(base({ stream: "" }), "rest"), null);
    assert.equal(inferRequestFrom(base({ params: {} }), "rest"), null);
    assert.equal(inferRequestFrom(base({ paramsText: "{oops" }), "webhook"), null);
  });
  test("paramsOf gives the effective params or the reason", () => {
    assert.deepEqual(paramsOf(base({ paramsText: '{"a":1}' }), "webhook"), { value: { a: 1 } });
    assert.ok(paramsOf(base({ params: {} }), "rest").error);
  });
});

describe("[builder-ui] sync form: PATCH sends only what the draft changed", () => {
  const saved: InflowSync = { id: "s1", tableId: "t1", connectionId: "conn1", name: "N", stream: "endpoint", params: { path: "/a" }, filters: null, trigger: "schedule", scheduleCron: "0 * * * *", mapping: [{ source: "$.id", columnId: "c_external_id" }], upsertKeyColumnId: "c_external_id", mode: "full", cursorField: null, cursorValue: "x", onDelete: "keep", enabled: true, webhookUrl: null };
  test("inputOfSync is the sync minus its server-owned fields, and a valid InflowSyncInput", () => {
    const i = inputOfSync(saved);
    assert.ok(InflowSyncInputSchema.safeParse(i).success);
    assert.equal("id" in i || "cursorValue" in i || "webhookUrl" in i || "tableId" in i, false);
  });
  test("diffSync: nothing changed is an empty body", () => assert.deepEqual(diffSync(inputOfSync(saved), inputOfSync(saved)), {}));
  test("diffSync: only the edited fields, so someone else's change to another field is not undone", () => {
    const base = inputOfSync(saved);
    const draft = { ...base, name: "Renamed", params: { path: "/a", pageSize: 5 } };
    const d = diffSync(base, draft);
    assert.deepEqual(d, { name: "Renamed", params: { path: "/a", pageSize: 5 } });
    assert.ok(InflowSyncInputSchema.partial().safeParse(d).success);
    assert.equal("enabled" in d || "scheduleCron" in d, false);
  });
  test("diffSync compares JSON values, not object identity or key order", () => {
    const base = { ...inputOfSync(saved), params: { a: 1, b: { c: [1, null] } } };
    assert.deepEqual(diffSync(base, { ...base, params: { b: { c: [1, null] }, a: 1 } }), {});
    assert.deepEqual(Object.keys(diffSync(base, { ...base, params: { a: 1, b: { c: [1, 2] } } })), ["params"]);
  });
  test("diffSync without a base (a create) is the whole input", () => {
    const i = inputOfSync(saved);
    assert.deepEqual(diffSync(null, i), i);
  });
  test("a draft built from a base and the diff applied to that base give the same input", () => {
    const base = inputOfSync(saved);
    const next = { ...base, enabled: false, mapping: [...base.mapping, { source: "$.n", columnId: "c_name" }] };
    assert.deepEqual({ ...base, ...diffSync(base, next) }, next);
  });
});

describe("[builder-ui] sync form: REST request body", () => {
  test("a POST body is a JSON field: any JSON value round-trips with its types", () => {
    for (const body of [{ q: "x", n: 1, ok: true, nil: null, list: [1, "a"] }, [1, 2], "text", 5, false, null]) {
      const p = { path: "/search", method: "POST", body };
      const f = restFormFrom(p)!;
      assert.ok(f, JSON.stringify(body));
      const r = restParamsFrom(f, p);
      assert.deepEqual(r.ok && r.value, p);
    }
  });
  test("typing a body sets it; clearing removes it; invalid JSON is an error on body", () => {
    const f = restFormFrom({ path: "/x", method: "POST" })!;
    const set = restParamsFrom({ ...f, body: '{"q":"{{cursor}}","limit":10}' }, {});
    assert.deepEqual(set.ok && set.value, { path: "/x", method: "POST", body: { q: "{{cursor}}", limit: 10 } });
    assert.deepEqual(restParamsFrom({ ...f, body: "  " }, { body: { old: 1 } }).ok && (restParamsFrom({ ...f, body: "  " }, { body: { old: 1 } }) as { value: object }).value, { path: "/x", method: "POST" });
    const bad = restParamsFrom({ ...f, body: "{oops" }, {});
    assert.ok(!bad.ok && bad.errors.body);
  });
});

describe("[builder-ui] sync form: inferred types warn, manifest types block", () => {
  const rec: TypeSchema = { type: "object", "x-wb-type": "object", properties: { id: text, when: { type: "string", "x-wb-type": "datetime" }, amount: text } };
  const draft = base({ mapping: [{ uid: 1, source: "$.id", columnId: "c_external_id" }, { uid: 2, source: "$.amount", columnId: "c_amount" }] });
  test("a mistyped row from an inferred schema is a warning: the build is ok and the row is named", () => {
    const r = syncInputFrom(draft, { columns, recordSchema: rec, schemaSource: "inferred" });
    assert.ok(r.ok);
    assert.ok(r.warnings["mapping:2"]);
    assert.equal(r.warnings["mapping:1"], undefined);
    assert.ok(InflowSyncInputSchema.safeParse(r.ok && r.value).success);
  });
  test("the same row from the connector's schema blocks, as the server would refuse it", () => {
    const r = syncInputFrom(draft, { columns, recordSchema: rec, schemaSource: "manifest" });
    assert.ok(!r.ok && r.errors["mapping:2"]);
  });
  test("what the server refuses regardless (a status column target, an unsupported path) still blocks with an inferred schema", () => {
    const cols = [...columns, col("stage", "status")];
    const r = syncInputFrom(base({ mapping: [{ uid: 1, source: "$.id", columnId: "c_stage" }], upsertKeyColumnId: null }), { columns: cols, recordSchema: rec, schemaSource: "inferred" });
    assert.ok(!r.ok && r.errors["mapping:1"]);
  });
  test("(a) datetime into a text column warns for an inferred schema", () => {
    const r = syncInputFrom(base({ mapping: [{ uid: 1, source: "$.when", columnId: "c_name" }, { uid: 2, source: "$.id", columnId: "c_external_id" }] }), { columns, recordSchema: rec, schemaSource: "inferred" });
    assert.ok(r.ok && r.warnings["mapping:1"]);
  });
});

describe("[rules] sync form: rule filters, rule and expression transforms, asOf", () => {
  test("a filter may call a rule; the names of its inputs are not operators, but their expressions are checked", () => {
    const call = { rule: ["is_site_visit", { trip_type: { var: "type" }, city: "pune" }, { version: 2 }] };
    assert.equal(hasUnsupportedFilterOps(call), null);
    assert.equal(hasUnsupportedFilterOps({ and: [call, { "==": [{ var: "status" }, "done"] }] }), null);
    assert.equal(hasUnsupportedFilterOps({ rule: ["x", { a: { log: 1 } }] }), "log");
    assert.deepEqual(ok(base({ filters: call as never })).filters, call);
  });

  test("asOf is a $.path into the record, sent as null when empty", () => {
    assert.equal(ok(base()).asOf, null);
    assert.equal(ok(base({ asOf: " $.trip_date " })).asOf, "$.trip_date");
    assert.match(errs(base({ asOf: "trip date" })).asOf ?? "", /path into the record/);
  });

  test("a saved asOf comes back into the draft, and a PATCH sends it only when it changed", () => {
    const saved = InflowSyncSchema.parse({ ...ok(base({ asOf: "$.day" })), id: "s1", tableId: "t1", cursorValue: null, webhookUrl: null });
    const draft = draftFromSync(saved);
    assert.equal(draft.asOf, "$.day");
    assert.deepEqual(diffSync(inputOfSync(saved), ok(draft)), {});
    assert.deepEqual(diffSync(inputOfSync(saved), ok({ ...draft, asOf: "" })), { asOf: null });
  });

  test("rule and expression transforms are kept as they are", () => {
    const mapping = [
      { uid: 1, source: "$.id", columnId: "c_external_id" },
      { uid: 2, source: "$.amount", columnId: "c_amount", transform: { rule: "to_rupees", pin: 3, inputs: { paise: { input: "value" } } } },
      { uid: 3, source: "$.name", columnId: "c_name", transform: { expression: { cat: [{ var: "value" }, "!"] } } },
    ];
    const value = ok(base({ mapping }));
    assert.deepEqual(value.mapping[1]!.transform, mapping[1]!.transform);
    assert.deepEqual(value.mapping[2]!.transform, mapping[2]!.transform);
  });
});

describe("[rules] sync form: an unfinished rule or expression transform", () => {
  test("needs a rule, an expression, and record paths for the inputs it reads", () => {
    const row = (transform: unknown) => base({ mapping: [{ uid: 1, source: "$.id", columnId: "c_external_id" }, { uid: 9, source: "$.amount", columnId: "c_amount", transform: transform as never }] });
    assert.match(errs(row({ rule: "", pin: null, inputs: {} }))["mapping:9"] ?? "", /rule/);
    assert.match(errs(row({ expression: null }))["mapping:9"] ?? "", /expression/);
    assert.match(errs(row({ rule: "fee", inputs: { km: { input: "$." } } }))["mapping:9"] ?? "", /path into the record/);
    ok(row({ rule: "fee", inputs: { km: { input: "$.km" }, base: { input: "value" }, rate: { const: 4.5 } } }));
  });
});
