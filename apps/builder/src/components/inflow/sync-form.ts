// The sync editor's draft and how it becomes an `InflowSyncInput` (Task 13). The rules mirror track E's
// `validateSyncShape` (syncs.service.ts) and the connector's params check, so a draft that builds here is one the server
// accepts on shape; the server stays the authority (type_mismatch, upsert_key_not_ready, quota_exceeded, ...).
import { LOGIC_OPERATORS_V2 } from "@wb/logic";
import type { ColumnDTO, InferSchemaRequest, InflowSync, InflowSyncInput, JsonLogic, PaginationKind, StreamManifest, SyncTransform, TypeSchema } from "@wb/types";
import { asPlatformError, describeError } from "../../lib/errors.ts";
import { stableJson } from "../workflow/template-rows.ts";
import { checkMapping, issuesByRow, parseSource } from "./mapping.ts";
import { isValidCron, normalizeCron } from "./schedule.ts";

export type MappingRow = { uid: number; source: string; columnId: string; transform?: SyncTransform; matchBy?: { columnId: string } };

export type SyncDraft = {
  name: string;
  connectionId: string | null;
  stream: string;
  /** The params object; edited through the connector's form. */
  params: Record<string, unknown>;
  /** Params as JSON text while they are edited in the JSON editor (null: `params` is authoritative). */
  paramsText: string | null;
  /** The REST form's raw values (null: derived from `params`), so half-typed input survives; it wins over `params` while set. */
  restForm: RestForm | null;
  filters: JsonLogic | null;
  trigger: InflowSyncInput["trigger"];
  /** '' when there is none. */
  scheduleCron: string;
  mapping: MappingRow[];
  upsertKeyColumnId: string | null;
  mode: InflowSyncInput["mode"];
  /** '' when there is none. Kept while the mode is full, so an unrelated edit does not change a stored value. */
  cursorField: string;
  onDelete: InflowSyncInput["onDelete"];
  enabled: boolean;
  /** The `$.path` of the record's date that picks the rule versions; '' when there is none (today). */
  asOf: string;
};

let uidCounter = 1;
export const newRowUid = (): number => uidCounter++;

export function emptyDraft(): SyncDraft {
  return { name: "", connectionId: null, stream: "", params: {}, paramsText: null, restForm: null, filters: null, trigger: "manual", scheduleCron: "", mapping: [], upsertKeyColumnId: null, mode: "full", cursorField: "", onDelete: "keep", enabled: true, asOf: "" };
}

/** The editable part of a saved sync: what a draft starts from, and what a PATCH is diffed against. */
export function inputOfSync(s: InflowSync): InflowSyncInput {
  return {
    connectionId: s.connectionId,
    name: s.name,
    stream: s.stream,
    params: s.params,
    filters: s.filters,
    trigger: s.trigger,
    scheduleCron: s.scheduleCron,
    mapping: s.mapping,
    upsertKeyColumnId: s.upsertKeyColumnId,
    mode: s.mode,
    cursorField: s.cursorField,
    onDelete: s.onDelete,
    enabled: s.enabled,
    asOf: s.asOf ?? null,
  };
}

/**
 * The fields of `next` that differ from `base` (JSON equality). A PATCH sends only these, so a draft that started from an
 * older version of the sync does not undo what someone else changed in fields it never touched. No base (a create): all.
 */
export function diffSync(base: InflowSyncInput | null, next: InflowSyncInput): Partial<InflowSyncInput> {
  if (base === null) return next;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(next) as (keyof InflowSyncInput)[]) if (stableJson(base[k]) !== stableJson(next[k])) out[k] = next[k];
  return out as Partial<InflowSyncInput>;
}

export const draftFromSync = (s: InflowSync): SyncDraft => draftFromInput(inputOfSync(s));

export function draftFromInput(s: InflowSyncInput): SyncDraft {
  return {
    name: s.name,
    connectionId: s.connectionId,
    stream: s.stream,
    params: s.params,
    paramsText: null,
    restForm: null,
    filters: s.filters,
    trigger: s.trigger,
    scheduleCron: s.scheduleCron ?? "",
    mapping: s.mapping.map((m) => ({ uid: newRowUid(), source: m.source, columnId: m.columnId, ...(m.transform ? { transform: m.transform } : {}), ...(m.matchBy ? { matchBy: m.matchBy } : {}) })),
    upsertKeyColumnId: s.upsertKeyColumnId,
    mode: s.mode,
    cursorField: s.cursorField ?? "",
    onDelete: s.onDelete,
    enabled: s.enabled,
    asOf: s.asOf ?? "",
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Dependent fields.

type StreamLike = Pick<StreamManifest, "key" | "params">;

/** A new connection means a new stream and params (the old ones belong to another connector); the same one changes nothing. */
export function withConnection(d: SyncDraft, connectionId: string, streams: StreamLike[]): SyncDraft {
  if (d.connectionId === connectionId) return d;
  const first = streams[0];
  return { ...d, connectionId, stream: first?.key ?? "", params: { ...(first?.params ?? {}) }, paramsText: null, restForm: null };
}

export function withStream(d: SyncDraft, stream: StreamLike): SyncDraft {
  if (d.stream === stream.key) return d;
  return { ...d, stream: stream.key, params: { ...(stream.params ?? {}) }, paramsText: null, restForm: null };
}

/** A webhook sync is incremental and keeps rows; only a scheduled sync has a cron. */
export function withTrigger(d: SyncDraft, trigger: SyncDraft["trigger"]): SyncDraft {
  return { ...d, trigger, scheduleCron: "", ...(trigger === "webhook" ? { mode: "incremental" as const, onDelete: "keep" as const } : {}) };
}

/** Only a full sync can mark or delete rows missing from the source. */
export function withMode(d: SyncDraft, mode: SyncDraft["mode"]): SyncDraft {
  return { ...d, mode, ...(mode === "incremental" ? { onDelete: "keep" as const } : {}) };
}

/** The server restarts a sync's cursor when its mode, stream, connection, cursor field or params change. */
type CursorFields = Pick<InflowSyncInput, "mode" | "stream" | "connectionId" | "cursorField" | "params">;
export function resetsCursor(before: CursorFields, after: CursorFields): boolean {
  return before.mode !== after.mode || before.stream !== after.stream || before.connectionId !== after.connectionId || before.cursorField !== after.cursorField || stableJson(before.params) !== stableJson(after.params);
}

// ---------------------------------------------------------------------------------------------------------------------
// Filters: the operators the server evaluates (track E `ALLOWED_OPS`, JSONLogic minus `log`; `var`/`missing` are rewritten).

// The server's superset (Track R Task 53): json-logic-js's allow-list plus the operators of the new evaluator (`rule`, `param`, ...).
const ALLOWED_OPS = new Set<string>([
  ...LOGIC_OPERATORS_V2,
  ...["var", "missing", "missing_some", "if", "?:", "and", "or", "filter", "map", "reduce", "all", "none", "some"],
  ...["==", "===", "!=", "!==", ">", ">=", "<", "<=", "!!", "!", "%", "in", "cat", "substr", "+", "*", "-", "/", "min", "max", "merge"],
]);

/** The first operator the server would refuse in `filters` (`invalid_config`), or null. */
export function hasUnsupportedFilterOps(rule: unknown): string | null {
  if (Array.isArray(rule)) {
    for (const r of rule) {
      const bad = hasUnsupportedFilterOps(r);
      if (bad) return bad;
    }
    return null;
  }
  if (rule === null || typeof rule !== "object") return null;
  const keys = Object.keys(rule);
  if (keys.length !== 1) return null; // a literal object
  const op = keys[0]!;
  if (!ALLOWED_OPS.has(op)) return op;
  const args = (rule as Record<string, unknown>)[op];
  // `{rule: [key, {input: expr}, {version}?]}`: the second item maps input names to expressions; the names are not operators
  if (op === "rule" && Array.isArray(args)) {
    const inputs: unknown = args[1];
    return inputs !== null && typeof inputs === "object" && !Array.isArray(inputs) ? hasUnsupportedFilterOps(Object.values(inputs)) : null;
  }
  return hasUnsupportedFilterOps(args);
}

// ---------------------------------------------------------------------------------------------------------------------
// Building the input.

export type SyncContext = {
  columns: ColumnDTO[];
  /** The confirmed record schema (manifest or inferred), or null when unknown. */
  recordSchema: TypeSchema | null;
  /**
   * Where `recordSchema` came from. The server type-checks only a connector's own schema (`manifest`): those type issues
   * block the save. Types inferred from a sample are the builder's guess, so their issues are warnings.
   */
  schemaSource?: "manifest" | "inferred";
  /** The connection's connector key, for the connector's params rules. */
  connectorKey?: string;
  /** Transform output schemas by `transformKey`. */
  fnOutputs?: Map<string, TypeSchema>;
};

export type SyncBuild = { ok: true; value: InflowSyncInput; warnings: Record<string, string> } | { ok: false; errors: Record<string, string>; warnings: Record<string, string> };

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The `mapping:<uid>` key of a row's error. */
export const rowErrorKey = (uid: number): string => `mapping:${uid}`;

/** The params a draft would send (from the JSON text, the REST form, or the object), or why they are unusable. */
export function paramsOf(d: SyncDraft, connectorKey: string | undefined): { value?: Record<string, unknown>; error?: string } {
  let params: Record<string, unknown> = d.params;
  if (d.paramsText !== null) {
    try {
      const parsed: unknown = JSON.parse(d.paramsText);
      if (isPlainObject(parsed)) params = parsed;
      else return { error: "Params must be a JSON object" };
    } catch {
      return { error: "Params are not valid JSON" };
    }
  } else if (d.restForm !== null) {
    const r = restParamsFrom(d.restForm, d.params);
    if (r.ok) params = r.value;
    else return { error: Object.values(r.errors)[0]! };
  }
  if (connectorKey === "rest") {
    if (typeof params.path !== "string" || !params.path.startsWith("/")) return { error: 'The request path must start with "/"' };
    if (params.recordPath !== undefined && (typeof params.recordPath !== "string" || parseSource(params.recordPath) === null)) return { error: 'The records path is not supported (use $.field or $["field name"])' };
  }
  return { value: params };
}

/** `POST /v1/inflow/infer-schema` body for the draft's source, or null while connection, stream or params are unusable. */
export function inferRequestFrom(d: SyncDraft, connectorKey: string | undefined): InferSchemaRequest | null {
  if (d.connectionId === null || d.connectionId === "" || d.stream === "") return null;
  const p = paramsOf(d, connectorKey);
  return p.value ? { connectionId: d.connectionId, stream: d.stream, params: p.value } : null;
}

export function syncInputFrom(d: SyncDraft, ctx: SyncContext): SyncBuild {
  const errors: Record<string, string> = {};
  const name = d.name.trim();
  if (name === "") errors.name = "Give the sync a name";
  if (d.connectionId === null || d.connectionId === "") errors.connectionId = "Pick a connection";
  if (d.stream === "") errors.stream = "Pick a stream";

  const p = paramsOf(d, ctx.connectorKey);
  if (p.error) errors.params = p.error;
  const params = p.value ?? d.params;

  const badOp = hasUnsupportedFilterOps(d.filters);
  if (badOp) errors.filters = `The filter operator "${badOp}" is not supported`;

  const cron = normalizeCron(d.scheduleCron);
  if (d.trigger === "schedule") {
    if (cron === "") errors.scheduleCron = "Pick a schedule";
    else if (!isValidCron(cron)) errors.scheduleCron = "That is not a valid five-field cron";
  }

  const cursorField = d.cursorField.trim();
  const asOf = d.asOf.trim();
  if (asOf !== "" && parseSource(asOf) === null) errors.asOf = 'Use a path into the record such as $.trip_date';
  if (d.trigger === "webhook") {
    if (d.mode !== "incremental") errors.mode = "A webhook sync must be incremental";
    if (d.onDelete !== "keep") errors.onDelete = "A webhook sync keeps rows";
  } else if (d.mode === "incremental" && cursorField === "") errors.cursorField = "An incremental sync needs a cursor field";
  if (d.mode === "incremental" && d.onDelete !== "keep" && d.trigger !== "webhook") errors.onDelete = "Only a full sync can mark or delete rows missing from the source";

  const complete: MappingRow[] = [];
  for (const r of d.mapping) {
    if (r.source.trim() === "") errors[rowErrorKey(r.uid)] = "Enter a source path";
    else if (parseSource(r.source) === null) errors[rowErrorKey(r.uid)] = 'Unsupported source path (use $.field or $["field name"])';
    else if (r.columnId === "") errors[rowErrorKey(r.uid)] = "Pick a column";
    else if (transformProblem(r.transform)) errors[rowErrorKey(r.uid)] = transformProblem(r.transform)!;
    else complete.push(r);
  }
  // Manifest types block (the server refuses them too). For an inferred schema only what the server refuses without any
  // schema (unknown column, status or system target, bad path, a column mapped twice) blocks; the type issues warn.
  const warnings: Record<string, string> = {};
  const inferred = ctx.schemaSource === "inferred";
  const rows = complete.map(toMapping);
  const blocking = checkMapping(inferred ? null : ctx.recordSchema, ctx.columns, rows, ctx.fnOutputs);
  const all = inferred ? checkMapping(ctx.recordSchema, ctx.columns, rows, ctx.fnOutputs) : blocking;
  for (const r of complete) {
    const found = blocking[r.columnId];
    if (found?.length) errors[rowErrorKey(r.uid)] = found.map((i) => i.message).join("; ");
    else if (inferred && all[r.columnId]?.length) warnings[rowErrorKey(r.uid)] = all[r.columnId]!.map((i) => i.message).join("; ");
  }

  if (d.upsertKeyColumnId !== null && !complete.some((r) => r.columnId === d.upsertKeyColumnId)) {
    errors.upsertKeyColumnId = "The upsert key column must be one of the mapped columns";
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors, warnings };
  return {
    ok: true,
    warnings,
    value: {
      connectionId: d.connectionId,
      name,
      stream: d.stream,
      params,
      filters: d.filters,
      trigger: d.trigger,
      scheduleCron: d.trigger === "schedule" ? cron : null,
      mapping: d.mapping.map(toMapping),
      upsertKeyColumnId: d.upsertKeyColumnId,
      mode: d.mode,
      cursorField: cursorField === "" ? null : cursorField,
      onDelete: d.onDelete,
      enabled: d.enabled,
      asOf: asOf === "" ? null : asOf,
    },
  };
}

/** What stops a rule or expression transform from being saved (the server checks the rule itself), or null. */
function transformProblem(t: SyncTransform | undefined): string | null {
  if (!t || "functionId" in t) return null;
  if ("expression" in t) return t.expression === null || t.expression === undefined ? "Write the transform expression" : null;
  if (t.rule === "") return "Pick the transform's rule";
  for (const [name, src] of Object.entries(t.inputs ?? {})) {
    if ("input" in src && src.input !== "value" && parseSource(src.input) === null) return `The input "${name}" needs a path into the record such as $.distance_km`;
  }
  return null;
}

const toMapping = (r: MappingRow) => ({ source: r.source, columnId: r.columnId, ...(r.transform ? { transform: r.transform } : {}), ...(r.matchBy ? { matchBy: r.matchBy } : {}) });

/** One line per problem that stops a save. */
export function draftIssues(d: SyncDraft, ctx: SyncContext): string[] {
  const r = syncInputFrom(d, ctx);
  return r.ok ? [] : Object.values(r.errors);
}

// ---------------------------------------------------------------------------------------------------------------------
// The REST connector's params (track E `RestSyncParams`): path, method, query templates, records path, pagination, page
// size. The manifest's `configSchema` describes the connection, not these, so the form is specific to `rest`.
// Anything the form cannot show as it is (a non-string query value, an odd pagination) sends the editor to JSON.

type QueryRow = { uid: number; key: string; value: string };
export type RestForm = {
  path: string;
  method: "" | "GET" | "POST";
  recordPath: string;
  pageSize: string;
  paginationKind: "" | PaginationKind;
  paginationParam: string;
  sizeParam: string;
  cursorPath: string;
  /** The request body as JSON text ('' none): any JSON value, sent as `params.body`. */
  body: string;
  query: QueryRow[];
};

const KINDS: PaginationKind[] = ["page", "offset", "cursor", "link_header", "none"];
const KNOWN = ["path", "method", "recordPath", "pageSize", "pagination", "query", "body"];

export const PAGINATION_KINDS = KINDS;

export function restFormFrom(p: Record<string, unknown>): RestForm | null {
  if (p.path !== undefined && typeof p.path !== "string") return null;
  if (p.method !== undefined && p.method !== "GET" && p.method !== "POST") return null;
  if (p.recordPath !== undefined && typeof p.recordPath !== "string") return null;
  if (p.pageSize !== undefined && typeof p.pageSize !== "number") return null;
  const form: RestForm = {
    path: (p.path as string | undefined) ?? "",
    method: (p.method as "GET" | "POST" | undefined) ?? "",
    recordPath: (p.recordPath as string | undefined) ?? "",
    pageSize: p.pageSize === undefined ? "" : String(p.pageSize),
    paginationKind: "",
    paginationParam: "",
    sizeParam: "",
    cursorPath: "",
    body: p.body === undefined ? "" : JSON.stringify(p.body, null, 2),
    query: [],
  };
  if (p.pagination !== undefined) {
    const g = p.pagination;
    if (!isPlainObject(g) || !KINDS.includes(g.kind as PaginationKind)) return null;
    for (const k of Object.keys(g)) if (!["kind", "param", "sizeParam", "cursorPath"].includes(k)) return null;
    for (const k of ["param", "sizeParam", "cursorPath"]) if (g[k] !== undefined && typeof g[k] !== "string") return null;
    form.paginationKind = g.kind as PaginationKind;
    form.paginationParam = (g.param as string | undefined) ?? "";
    form.sizeParam = (g.sizeParam as string | undefined) ?? "";
    form.cursorPath = (g.cursorPath as string | undefined) ?? "";
  }
  if (p.query !== undefined) {
    if (!isPlainObject(p.query) || Object.values(p.query).some((v) => typeof v !== "string")) return null;
    form.query = Object.entries(p.query as Record<string, string>).map(([key, value]) => ({ uid: newRowUid(), key, value }));
  }
  return form;
}

export type RestBuild = { ok: true; value: Record<string, unknown> } | { ok: false; errors: Record<string, string> };

/** The params object for a form: the original's other keys (a `body`, anything unknown) are kept exactly as they were. */
export function restParamsFrom(f: RestForm, original: Record<string, unknown>): RestBuild {
  const errors: Record<string, string> = {};
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(original).filter(([k]) => !KNOWN.includes(k)));
  const path = f.path.trim();
  if (!path.startsWith("/")) errors.path = 'The path must start with "/"';
  else out.path = path;
  if (f.method !== "") out.method = f.method;
  const recordPath = f.recordPath.trim();
  if (recordPath !== "") {
    if (parseSource(recordPath) === null) errors.recordPath = 'Use $ or $.field.path (or $["field name"])';
    else out.recordPath = recordPath;
  }
  const size = f.pageSize.trim();
  if (size !== "") {
    const n = Number(size);
    if (!/^\d+$/.test(size) || n < 1 || n > 1000) errors.pageSize = "A whole number from 1 to 1000";
    else out.pageSize = n;
  }
  if (f.paginationKind !== "") {
    out.pagination = {
      kind: f.paginationKind,
      ...(f.paginationParam.trim() !== "" ? { param: f.paginationParam.trim() } : {}),
      ...(f.sizeParam.trim() !== "" ? { sizeParam: f.sizeParam.trim() } : {}),
      ...(f.cursorPath.trim() !== "" ? { cursorPath: f.cursorPath.trim() } : {}),
    };
  }
  if (f.body.trim() !== "") {
    try {
      out.body = JSON.parse(f.body);
    } catch {
      errors.body = "The body is not valid JSON";
    }
  }
  const query: Record<string, string> = {};
  for (const r of f.query) {
    const key = r.key.trim();
    if (key === "") continue;
    if (Object.hasOwn(query, key)) errors.query = `The query parameter "${key}" appears twice`;
    query[key] = r.value;
  }
  if (Object.keys(query).length > 0) out.query = query;
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value: out };
}

/**
 * A canonical string of a draft, for "is this different from what is saved?": rows by content not uid, the REST form
 * and the JSON text folded into `params` whenever they are valid (so typing a value back is not a change).
 */
export function draftKey(d: SyncDraft): string {
  let params = d.params;
  let restForm: unknown = null;
  let paramsText: string | null = null;
  if (d.paramsText !== null) {
    try {
      const parsed: unknown = JSON.parse(d.paramsText);
      if (isPlainObject(parsed)) params = parsed;
      else paramsText = d.paramsText;
    } catch {
      paramsText = d.paramsText;
    }
  } else if (d.restForm) {
    const r = restParamsFrom(d.restForm, d.params);
    if (r.ok) params = r.value;
    else restForm = { ...d.restForm, query: d.restForm.query.map((q) => [q.key, q.value]) };
  }
  return stableJson({ ...d, params, paramsText, restForm, mapping: d.mapping.map(toMapping) });
}

// ---------------------------------------------------------------------------------------------------------------------
// A refused or failed save, in the shape the editor shows it.

export type Refusal = {
  title: string;
  /** Messages for named fields (the server's `details.field`, or the upsert key). */
  fields: Record<string, string>;
  /** Messages by mapping row index (`mapping[i]…` issue or problem paths). */
  rowMessages: Record<number, string[]>;
  /** Everything else the server said. */
  general: string[];
  /** A 4xx answer: the value was understood and refused (keep the draft, name the reason), not a transport failure. */
  refused: boolean;
};

export function refusalOf(e: unknown): Refusal {
  const d = describeError(e);
  const err = asPlatformError(e);
  const out: Refusal = { title: d.title, fields: {}, rowMessages: {}, general: [], refused: !!err && err.status >= 400 && err.status < 500 };
  if (d.issues) {
    const { rows, other } = issuesByRow(d.issues);
    for (const [i, list] of Object.entries(rows)) out.rowMessages[Number(i)] = list.map((x) => x.message);
    out.general.push(...other.map((x) => x.message));
  }
  if (d.problems) {
    for (const p of d.problems) {
      const m = /^mapping\[(\d+)\](?:[.[].*)?$/.exec(p.path);
      if (m) (out.rowMessages[Number(m[1])] ??= []).push(p.message);
      else out.general.push(p.message);
    }
  }
  const details = err?.details;
  if (err?.code === "invalid_config" && isPlainObject(details) && typeof details.field === "string" && e instanceof Error) out.fields[details.field] = e.message;
  if (err?.code === "upsert_key_not_ready") {
    const key = isPlainObject(details) && typeof details.columnKey === "string" ? ` (column "${details.columnKey}")` : "";
    out.fields.upsertKeyColumnId = `${d.title}${key}`;
  }
  return out;
}
