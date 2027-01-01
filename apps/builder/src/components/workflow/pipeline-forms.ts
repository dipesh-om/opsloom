// Pure form logic for the transition inspector's API checks, transforms and post-actions (spec §2.8.1 stages 4, 5, 7).
// The server validates and recomputes everything; these functions only build well-formed requests and say what is
// wrong with a draft before it is sent. `previewPreCall` is UX only.
import { passes, resolvePath } from "@wb/forms/logic";
import type { EmitOn, FunctionRef, MappingTarget, PostAction, PreCall, RuleAsOf, RuleInputMapping, Transform, TypeIssue, TypeSchema } from "@wb/types";
import type { CheckSample } from "./check-preview.ts";

export const MAX_TIMEOUT_MS = 10_000;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_AGE_MINUTES = 10;

const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
const KEY_MESSAGE = "Use lowercase letters, digits and underscores, starting with a letter";
const OPERATION_RE = /^[^.\s]+\.[^.\s]+$/;

type Result<T, E> = { ok: true; value: T } | { ok: false; errors: E };

export type PreCallDraft = {
  key: string;
  operation: string;
  inputs: Record<string, unknown>;
  map: Record<string, string>;
  pass?: unknown;
  message: string;
  timeoutMs?: number;
  maxAgeMinutes?: number;
  /** The picked operation's `readOnly` flag when known; `false` is refused (D: `precall_not_read_only`). */
  readOnly?: boolean | null;
};

/** A draft API check → a `PreCall` (defaults: timeout 10000 ms, max age 10 minutes), or per-field messages. */
export function preCallFrom(d: PreCallDraft): Result<PreCall, Record<string, string>> {
  const errors: Record<string, string> = {};
  if (!KEY_RE.test(d.key)) errors.key = KEY_MESSAGE;
  if (!OPERATION_RE.test(d.operation.trim())) errors.operation = "Pick a connector operation";
  else if (d.readOnly === false) errors.operation = "This operation changes data (it is not read-only), so it cannot run before the transition commits";
  if (d.pass === undefined || d.pass === null) errors.pass = "Add the condition that lets the transition go ahead";
  if (!d.message.trim()) errors.message = "Enter the message people see when it fails";
  const timeoutMs = d.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100) errors.timeoutMs = "At least 100 ms";
  else if (timeoutMs > MAX_TIMEOUT_MS) errors.timeoutMs = `At most ${MAX_TIMEOUT_MS} ms`;
  const maxAgeMinutes = d.maxAgeMinutes ?? DEFAULT_MAX_AGE_MINUTES;
  if (!Number.isFinite(maxAgeMinutes) || maxAgeMinutes < 0) errors.maxAgeMinutes = "0 or more minutes";
  for (const [k, path] of Object.entries(d.map)) {
    if (k.trim() === "") errors.map = "Name every mapped value";
    else if (!path.startsWith("$")) errors.map = `The path for "${k}" must start with $ (for example $.total)`;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { key: d.key, operation: d.operation.trim(), inputs: d.inputs, map: d.map, pass: d.pass as PreCall["pass"], message: d.message, timeoutMs, maxAgeMinutes } };
}

/** The API checks list: every check valid and keys unique. Errors are by position. */
export function preCallsFrom(drafts: PreCallDraft[]): Result<PreCall[], Record<number, Record<string, string>>> {
  const errors: Record<number, Record<string, string>> = {};
  const value: PreCall[] = [];
  drafts.forEach((d, n) => {
    const r = preCallFrom(d);
    if (r.ok) value.push(r.value);
    else errors[n] = r.errors;
    if (drafts.some((o, m) => m !== n && o.key === d.key)) errors[n] = { ...errors[n], key: "Another API check has this key" };
  });
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}

export type MappingRow = { field: string; target: MappingTarget };
const targetValue = (t: MappingTarget) => ("column" in t ? t.column : t.run);

/** Rows of `output → column / run variable` → the record, or one message per row index. */
export function mappingFrom(rows: MappingRow[]): Result<Record<string, MappingTarget>, Record<number, string>> {
  const errors: Record<number, string> = {};
  const value: Record<string, MappingTarget> = {};
  const targets = new Set<string>();
  rows.forEach((r, n) => {
    const tk = `${"column" in r.target ? "column" : "run"}:${targetValue(r.target)}`;
    if (r.field.trim() === "") errors[n] = "Enter the output name";
    else if (targetValue(r.target).trim() === "") errors[n] = "Pick where it goes";
    else if (Object.prototype.hasOwnProperty.call(value, r.field)) errors[n] = "This output is mapped twice";
    else if (targets.has(tk)) errors[n] = "Another output is written to this target";
    else {
      value[r.field] = r.target;
      targets.add(tk);
    }
  });
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}

type FunctionTransformDraft = { key: string; function: FunctionRef; map: Record<string, MappingTarget> };
/** A rule transform (Track R Task 56): `pin: null` follows the version in force; no `asOf` runs as of today. */
export type RuleTransformDraft = { key: string; rule: string; pin: number | null; inputs: RuleInputMapping; asOf?: RuleAsOf; map: Record<string, MappingTarget> };
export type TransformDraft = FunctionTransformDraft | RuleTransformDraft;

export const isRuleTransformDraft = (d: TransformDraft): d is RuleTransformDraft => "rule" in d;

/** Why a rule transform's input mapping can't be saved: a source with nothing picked, or a linked row (refused by the server, `rule_input_unsupported`). */
function ruleInputsProblem(inputs: RuleInputMapping): string | null {
  for (const [name, src] of Object.entries(inputs)) {
    if ("link" in src) return `Input ${name} reads a linked row, which a transform cannot do yet`;
    if ("expr" in src ? src.expr === null || src.expr === undefined : "const" in src ? false : Object.values(src)[0] === "") return `Input ${name}: pick where its value comes from`;
  }
  return null;
}

/** The transforms list: each with a key, a function or a rule, and at least one mapped output. Errors are by position. */
export function transformsFrom(drafts: TransformDraft[]): Result<Transform[], Record<number, Record<string, string>>> {
  const errors: Record<number, Record<string, string>> = {};
  drafts.forEach((d, n) => {
    const e: Record<string, string> = {};
    if (!KEY_RE.test(d.key)) e.key = KEY_MESSAGE;
    else if (drafts.some((o, m) => m !== n && o.key === d.key)) e.key = "Another transform has this key";
    if (isRuleTransformDraft(d)) {
      if (d.rule === "") e.rule = "Pick a rule";
      const inputs = ruleInputsProblem(d.inputs);
      if (inputs) e.inputs = inputs;
      if (d.asOf && Object.values(d.asOf)[0] === "") e.asOf = "Pick the date the rule runs as of";
    } else if (d.function.functionId === "") e.function = "Pick a function";
    if (Object.keys(d.map).length === 0) e.map = "Map at least one output";
    if (Object.keys(e).length > 0) errors[n] = e;
  });
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: drafts.map((d): Transform =>
      isRuleTransformDraft(d) ? { key: d.key, rule: d.rule, pin: d.pin, inputs: d.inputs, ...(d.asOf ? { asOf: d.asOf } : {}), map: d.map } : { key: d.key, function: d.function, map: d.map },
    ),
  };
}

export type PostActionDraft = {
  /** Default `transition` (a transition's post-actions); state and run emitters name their own hook (Task 11). */
  emitOn?: EmitOn;
  target: PostAction["target"];
  config: Record<string, unknown>;
  condition?: PostAction["condition"];
  payloadMapping?: Record<string, unknown>;
  retry?: PostAction["retry"] | undefined;
  onFailure?: { notify?: string[]; fireTransition?: string } | null;
  writeBack?: Record<string, MappingTarget> | null;
  transform?: FunctionRef | null;
  enabled?: boolean;
};

/**
 * A draft post-action → the emitter body (`emitOn: 'transition'` unless the draft names another hook, enabled unless
 * said otherwise), or per-field
 * messages. A connector post-action needs an operation; an empty retry, failure policy or write-back becomes null.
 */
export function postActionFrom(d: PostActionDraft): Result<Omit<PostAction, "id">, Record<string, string>> {
  const errors: Record<string, string> = {};
  if (d.target === "connector") {
    const op = typeof d.config.operation === "string" ? d.config.operation.trim() : "";
    if (op === "") errors.operation = "Pick an operation";
  }
  let retry: PostAction["retry"] = null;
  if (d.retry) {
    if (!Number.isInteger(d.retry.max) || d.retry.max < 0) errors.retryMax = "A whole number, 0 or more";
    if (!Number.isFinite(d.retry.baseSeconds) || d.retry.baseSeconds < 0) errors.retryBase = "0 or more seconds";
    retry = d.retry;
  }
  const notify = (d.onFailure?.notify ?? []).filter((r) => r !== "");
  const fire = d.onFailure?.fireTransition ?? "";
  const onFailure: PostAction["onFailure"] = notify.length === 0 && fire === "" ? null : { ...(notify.length > 0 ? { notify } : {}), ...(fire !== "" ? { fireTransition: fire } : {}) };
  const writeBack = d.writeBack && Object.keys(d.writeBack).length > 0 ? d.writeBack : null;
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      emitOn: d.emitOn ?? "transition",
      target: d.target,
      config: d.config,
      condition: d.condition ?? null,
      payloadMapping: d.payloadMapping ?? {},
      retry,
      onFailure,
      writeBack,
      transform: d.transform ?? null,
      enabled: d.enabled ?? true,
    },
  };
}

export type TokenSources = {
  columns: { key: string; deletedAt?: string | null }[];
  runVariables: TypeSchema | null;
  /** Keys of the transition form's fields. */
  inputKeys: string[];
  /** Earlier API checks and the values they map (`calls.<key>.<output>`). */
  calls: { key: string; outputs: string[] }[];
  stage: "pre_call" | "post_action";
};

/**
 * The `{{…}}` tokens an input template offers, by the roots the engine renders it over (Track D): API check inputs over
 * row, input, run and actor; post-action inputs over payload, run, row and calls.
 * INTERFACE NOTE (open, G1): D's pre-call `pass` is evaluated over `{ok, status, body}` and `map` over `{status, body}`,
 * while this UI (per the F plan) offers `calls.<key>.<name>` in the pass condition; kept as planned until decided.
 */
export function callTokens(s: TokenSources): string[] {
  const row = s.columns.filter((c) => !c.deletedAt).map((c) => `{{row.${c.key}}}`);
  const run = Object.keys(s.runVariables?.properties ?? {}).map((k) => `{{run.context.${k}}}`);
  if (s.stage === "pre_call") return [...row, ...s.inputKeys.map((k) => `{{input.${k}}}`), ...run, "{{actor.id}}"];
  return [...row, ...run, ...s.calls.flatMap((c) => c.outputs.map((o) => `{{calls.${c.key}.${o}}}`))];
}

/** `type_mismatch` issues assigned to the mapping row whose field their path names; unmatched issues are left out. */
export function issuesByField(issues: TypeIssue[], fields: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const i of issues) {
    const segments = i.path.split(".");
    const field = [...segments].reverse().find((s) => fields.includes(s));
    if (field === undefined) continue;
    (out[field] ??= []).push(`Type error: ${i.expected ? `expected ${i.expected}: ` : ""}${i.message}`);
  }
  return out;
}

/**
 * What an API check would do with `output` (the operation's response): its mapped values and whether the pass
 * condition holds. Preview only: the server calls the operation itself and recomputes both.
 */
export function previewPreCall(p: PreCall, sample: CheckSample, output: unknown): { mapped: Record<string, unknown>; passed: boolean } {
  const mapped: Record<string, unknown> = {};
  for (const [k, path] of Object.entries(p.map)) {
    const v = resolvePath(output, path);
    mapped[k] = v === undefined ? null : v;
  }
  let passed: boolean;
  try {
    passed = passes(p.pass, { ...sample, calls: { ...sample.calls, [p.key]: mapped } });
  } catch {
    passed = false;
  }
  return { mapped, passed };
}

/** `calls.<key>.<output>` paths of API checks for the condition editor. */
export function callConditionPaths(calls: { key: string; outputs: string[] }[]): { path: string; label: string }[] {
  return calls.flatMap((c) => c.outputs.map((o) => ({ path: `calls.${c.key}.${o}`, label: `${c.key}: ${o}` })));
}

/** `"connector.operation"` → its two keys (either empty when missing). */
export function splitOperation(op: string): { connector: string; operation: string } {
  const at = op.indexOf(".");
  return at < 0 ? { connector: op, operation: "" } : { connector: op.slice(0, at), operation: op.slice(at + 1) };
}

/** The text shown for a template input: strings as they are, other JSON values as JSON. */
export const textOfInput = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/**
 * The inputs record for the edited `texts`: an empty text drops the input, and an input whose text still equals the
 * text of its original non-string value keeps that value (a number stays a number), anything else is the text.
 */
export function inputsFromText(orig: Record<string, unknown>, texts: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, t] of Object.entries(texts)) {
    if (t === "") continue;
    const o = orig[k];
    out[k] = o !== undefined && typeof o !== "string" && textOfInput(o) === t ? o : t;
  }
  return out;
}

/** A connector post-action's config (D): `{operation, inputs}`; other keys of the existing config are kept. */
export function connectorConfig(base: Record<string, unknown> | undefined, operation: string, inputs: Record<string, unknown>): Record<string, unknown> {
  return { ...(base ?? {}), operation, inputs };
}

/** The `inputs` of a connector post-action's config (empty when absent or not an object). */
export function configInputs(config: Record<string, unknown> | undefined): Record<string, unknown> {
  const v = config?.inputs;
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The new order after moving the card at `n` by one place, and every card's position (its index, so all-zero positions are renumbered too). */
export function positionsAfterMove(keys: string[], n: number, by: -1 | 1): { order: string[]; positions: Record<string, number> } {
  const order = [...keys];
  const m = n + by;
  if (m >= 0 && m < order.length && n >= 0 && n < order.length) [order[n], order[m]] = [order[m], order[n]];
  return { order, positions: Object.fromEntries(order.map((k, i) => [k, i])) };
}

export type EmitterRowLike<D extends { id: string }> = { uid: number; /** Channel key part. */ rowKey: string; id: string | null; dto: D | null };

/**
 * The card rows after the graph's emitters change: rows stay in order (a create still in flight stays, a created id is
 * attached to its row instead of appearing twice), emitters not yet shown are appended by position under the channel
 * key of the session row that created them, and removed ids never come back from a stale graph.
 */
export function mergeRows<D extends { id: string; position?: number }>(prev: EmitterRowLike<D>[], emitters: D[], created: ReadonlyMap<string, string>, removed: ReadonlySet<string>, nextUid: () => number): EmitterRowLike<D>[] {
  const rows = prev
    .map((r) => {
      const id = r.id ?? created.get(r.rowKey) ?? null;
      return { ...r, id, dto: id ? (emitters.find((e) => e.id === id) ?? r.dto) : r.dto };
    })
    .filter((r) => !(r.id && removed.has(r.id)));
  const shown = new Set(rows.flatMap((r) => (r.id ? [r.id] : [])));
  const fresh = emitters.filter((e) => !shown.has(e.id) && !removed.has(e.id)).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  for (const e of fresh) {
    const alias = [...created].find(([, id]) => id === e.id)?.[0];
    rows.push({ uid: nextUid(), rowKey: alias ?? e.id, id: e.id, dto: e });
  }
  return rows;
}

/** Server `invalid_definition` problems assigned to the mapping row whose field their path names (`writeBack.<field>`). */
export function problemsByField(problems: { path: string; message: string }[], fields: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const p of problems) {
    const field = [...p.path.split(".")].reverse().find((s) => fields.includes(s));
    if (field !== undefined) (out[field] ??= []).push(p.message);
  }
  return out;
}

/** The issues for one transform: those whose path names its key; issues that name no transform at all apply to every transform. */
export function scopeIssues(issues: TypeIssue[], key: string, allKeys: string[]): TypeIssue[] {
  const names = (i: TypeIssue) => i.path.split(".");
  const scoped = issues.filter((i) => names(i).some((s) => allKeys.includes(s)));
  return issues.filter((i) => (scoped.includes(i) ? names(i).includes(key) : true));
}
