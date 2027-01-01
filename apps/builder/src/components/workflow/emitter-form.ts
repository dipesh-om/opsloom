// Pure form logic for emitters (post-actions that are not part of one transition's connector list): the workflow's
// run-end emitters, a state's enter and exit emitters and a transition's non-connector post-actions. The server
// validates and type-checks again (`type_mismatch`, `invalid_definition`); these functions build a well-formed
// `EmitterInput` and say what is wrong with a draft before it is sent. Retry, failure policy, write-back and transform
// are shared with the transition After tab (`postActionFrom`).
//
// Config per target (Track D Tasks 8-9): event `{eventType}`, invoker `{invokerId}`, webhook `{url, headers?}`, notify
// `{to: {kind, value?}, title, body?}`, create_row `{table: <table KEY>, mapping}`, update_row `{table, rowRef, mapping}`
// (mapping = column key → template over {payload, run, row}), connector `{operation, inputs}`.
import type { EmitOn, EmitterInput, EmitterTarget } from "@wb/types";
import { postActionFrom, type PostActionDraft } from "./pipeline-forms.ts";

type Result<T, E> = { ok: true; value: T } | { ok: false; errors: E };

export const EMIT_ON_LABEL: Record<EmitOn, string> = {
  state_enter: "When a run enters the state",
  state_exit: "When a run leaves the state",
  transition: "After the transition",
  run_completed: "When the run completes",
  run_failed: "When the run fails",
};
export const TARGET_LABEL: Record<EmitterTarget, string> = {
  event: "Publish an event",
  invoker: "Call another workflow's initiator",
  webhook: "POST a webhook",
  notify: "Notify people",
  create_row: "Create a row",
  update_row: "Update a row",
  connector: "Call a connector operation",
};
export const TARGETS = Object.keys(TARGET_LABEL) as EmitterTarget[];

export const NOTIFY_KINDS = [
  { kind: "starter", label: "Whoever started the run", needsValue: false },
  { kind: "admins", label: "Workspace admins", needsValue: false },
  { kind: "members", label: "All members", needsValue: false },
  { kind: "role", label: "Members with a role", needsValue: true },
  { kind: "column", label: "The member in a column of the row", needsValue: true },
  { kind: "user", label: "One person", needsValue: true },
] as const;

export type EmitterDraft = PostActionDraft & { emitOn: EmitOn; stateKey?: string; transitionKey?: string; position?: number };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Where each hook lives: state hooks name a state, `transition` names a transition, run hooks name neither. */
export function placementOf(emitOn: EmitOn): "state" | "transition" | "run" {
  return emitOn === "state_enter" || emitOn === "state_exit" ? "state" : emitOn === "transition" ? "transition" : "run";
}

/** The config a new emitter of `target` starts with. */
export function defaultConfig(target: EmitterTarget): Record<string, unknown> {
  switch (target) {
    case "notify":
      return { to: { kind: "admins" }, title: "{{run.workflow}} reached {{run.state}}" };
    case "create_row":
    case "update_row":
      return { table: "", mapping: {} };
    case "webhook":
      return { url: "" };
    case "connector":
      return { operation: "", inputs: {} };
    default:
      return {};
  }
}

/** Per-target problems with `config`, keyed by field. */
export function configErrors(target: EmitterTarget, config: Record<string, unknown>): Record<string, string> {
  const errors: Record<string, string> = {};
  switch (target) {
    case "event":
      if (text(config.eventType) === "") errors.eventType = "Pick an event type";
      break;
    case "invoker":
      if (text(config.invokerId) === "") errors.invokerId = "Pick the initiator to call";
      break;
    case "webhook": {
      const url = text(config.url);
      let ok = false;
      try {
        const u = new URL(url);
        ok = u.protocol === "https:" || u.protocol === "http:";
      } catch {
        ok = false;
      }
      if (!ok) errors.url = "Enter a full http(s) URL";
      if (config.headers !== undefined && !isObject(config.headers)) errors.headers = "Headers must be a set of names and values";
      else if (isObject(config.headers) && Object.values(config.headers).some((v) => typeof v === "string" && v.trim() === "")) errors.headers = "Every header needs a value";
      break;
    }
    case "notify": {
      const to = isObject(config.to) ? config.to : {};
      const kind = NOTIFY_KINDS.find((k) => k.kind === to.kind);
      if (!kind) errors.notifyKind = "Pick who to notify";
      else if (kind.needsValue && text(to.value) === "") errors.notifyValue = kind.kind === "role" ? "Pick a role" : kind.kind === "column" ? "Pick a member column" : "Enter the user id";
      if (text(config.title) === "") errors.title = "Enter the notification title";
      break;
    }
    case "create_row":
    case "update_row": {
      if (text(config.table) === "") errors.table = "Pick the table";
      if (!isObject(config.mapping) || Object.keys(config.mapping).length === 0) errors.mapping = "Set at least one column";
      if (target === "update_row" && text(config.rowRef) === "") errors.rowRef = "Enter which row to update, for example $.row.id or {{payload.vendor_id}}";
      break;
    }
    default:
      break;
  }
  return errors;
}

/**
 * A draft emitter → the `EmitterInput`, or a message per field. State hooks need a state key and `transition` a
 * transition key (the other placement key is dropped); the target's config, retry and failure policy are checked.
 */
export function emitterInputFrom(d: EmitterDraft): Result<EmitterInput, Record<string, string>> {
  const errors: Record<string, string> = { ...configErrors(d.target, d.config) };
  const where = placementOf(d.emitOn);
  if (where === "state" && text(d.stateKey) === "") errors.stateKey = "Pick the state";
  if (where === "transition" && text(d.transitionKey) === "") errors.transitionKey = "Pick the transition";
  const base = postActionFrom(d);
  if (!base.ok) Object.assign(errors, base.errors);
  if (Object.keys(errors).length > 0 || !base.ok) return { ok: false, errors };
  return {
    ok: true,
    value: {
      ...base.value,
      ...(where === "state" ? { stateKey: text(d.stateKey) } : {}),
      ...(where === "transition" ? { transitionKey: text(d.transitionKey) } : {}),
      ...(d.position !== undefined ? { position: d.position } : {}),
    },
  };
}

/** A plain-text one-liner about an emitter's target, for its card header. */
export function describeTarget(target: EmitterTarget, config: Record<string, unknown>): string {
  switch (target) {
    case "event":
      return text(config.eventType) || "no event type yet";
    case "webhook":
      return text(config.url) || "no URL yet";
    case "notify":
      return NOTIFY_KINDS.find((k) => isObject(config.to) && k.kind === config.to.kind)?.label ?? "nobody yet";
    case "create_row":
    case "update_row":
      return text(config.table) || "no table yet";
    case "connector":
      return text(config.operation) || "no operation yet";
    default:
      return "";
  }
}

/** Editable value rows (column key → template text) of a create_row / update_row `config.mapping`. */
export const mappingColumns = (config: Record<string, unknown>): string[] => (isObject(config.mapping) ? Object.keys(config.mapping) : []);

/** Which editor of a hook a list is: the After tab's connector cards, its other post-actions, or the only list of the hook. */
export type ListRole = "connector-list" | "other-list" | "only-list";
/** Positions of the "other" post-actions start here, after any number of connector cards (which start at 0). */
export const HOOK_POSITION_BASE = 1000;
/**
 * The `position` of the emitter at `index` of its list. One transition hook is edited in two lists (connector cards, then the
 * other post-actions), so their positions must never tie: D fires by (position, id), and the UI order is connectors first.
 * INTERFACE NOTE: 02 has one `position` per emitter and no ordering across editors; this is the F-side convention.
 */
export const positionIn = (role: ListRole, index: number): number => (role === "other-list" ? HOOK_POSITION_BASE + index : index);
