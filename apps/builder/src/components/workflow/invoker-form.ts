// Pure form logic for the workflow's initiators (invokers; spec §2.8.1 "Initiators"). The server validates everything
// again (cron by `private.schedule_invoker`, the input mapping by `checkMapping` → `type_mismatch`); these functions
// build a well-formed `InvokerInput` and say what is wrong with a draft before it is sent.
//
// Config per kind (Track D Task 14): manual `{defaults?}`, webhook `{inputSchema?}`, schedule `{cron, payload?}`,
// event `{eventType}`, row_created `{}`, row_updated `{columns?, condition?}`, inflow_event `{syncId?, ops?}`; signal mode
// also needs `config.correlationPath`; create_row_and_start needs `tableId`.
import type { InvokerDTO, InvokerInput, InvokerKind, InvokerMode } from "@wb/types";
import { isValidCron } from "../inflow/schedule.ts";

type Result<T, E> = { ok: true; value: T } | { ok: false; errors: E };

export const KIND_LABEL: Record<InvokerKind, string> = {
  manual: "Manual start",
  webhook: "Webhook",
  schedule: "Schedule",
  event: "Event",
  row_created: "Row created",
  row_updated: "Row updated",
  inflow_event: "Inflow sync",
};
export const KINDS = Object.keys(KIND_LABEL) as InvokerKind[];

export const MODE_LABEL: Record<InvokerMode, string> = {
  start: "Start a run",
  signal: "Signal a waiting run",
  create_row_and_start: "Create a row, then start a run",
};

/**
 * The modes each kind offers. A signal needs an incoming payload with a correlation key (webhook, event); a schedule and
 * the row and Inflow triggers can only start runs. Any kind that carries a payload can create a row and start on it.
 * (Interface note: 02 lists the three modes without a kind matrix; this follows spec §2.8.1.)
 */
export const MODES_BY_KIND: Record<InvokerKind, InvokerMode[]> = {
  manual: ["start"],
  webhook: ["start", "signal", "create_row_and_start"],
  schedule: ["start", "create_row_and_start"],
  event: ["start", "signal", "create_row_and_start"],
  row_created: ["start"],
  row_updated: ["start"],
  inflow_event: ["start", "create_row_and_start"],
};

const ROW_KINDS: readonly InvokerKind[] = ["row_created", "row_updated", "inflow_event"];
/** Config keys the form edits itself; every other key of an existing config is kept as it is. */
const OWNED = ["cron", "eventType", "columns", "syncId", "ops", "correlationPath", "input"] as const;

export type InflowOp = "inserted" | "updated";

export type InvokerDraft = {
  kind: InvokerKind;
  mode: InvokerMode;
  enabled?: boolean;
  /** Table id: row triggers, Inflow triggers and create_row_and_start. */
  tableId?: string | null;
  cron?: string;
  eventType?: string;
  /** row_updated: only when one of these columns changes (empty = any column). */
  columns?: string[];
  syncId?: string;
  ops?: InflowOp[];
  signalTransitionKey?: string | null;
  correlationPath?: string;
  /**
   * `input_mapping`. For start: run input field → template (`{{payload.x}}` or `$.payload.x`); empty passes the payload as
   * it is. For create_row_and_start (D): the new ROW's column values → template. Not sent in signal mode.
   */
  inputMapping?: Record<string, unknown>;
  /** create_row_and_start only: `config.input`, the run's own input (templates over `{payload}`); D defaults it to `{}`. */
  runInput?: Record<string, unknown>;
  /** Config keys this form does not edit (manual defaults, webhook input schema, schedule payload, row_updated condition). */
  extra?: Record<string, unknown>;
};

export const needsTable = (kind: InvokerKind, mode: InvokerMode): boolean => ROW_KINDS.includes(kind) || mode === "create_row_and_start";

/** A fresh draft of `kind`, starting a run. */
export function defaultDraft(kind: InvokerKind, correlationPath?: string | null): InvokerDraft {
  return {
    kind,
    mode: "start",
    enabled: true,
    tableId: null,
    ...(kind === "schedule" ? { cron: "0 9 * * 1-5" } : {}),
    ...(correlationPath ? { correlationPath } : {}),
    inputMapping: {},
    runInput: {},
    extra: {},
  };
}

/** Switching kind keeps the mode when the new kind offers it, and drops what belonged to the old kind. */
export function withKind(d: InvokerDraft, kind: InvokerKind): InvokerDraft {
  const fresh = defaultDraft(kind, d.correlationPath);
  const mode = MODES_BY_KIND[kind].includes(d.mode) ? d.mode : fresh.mode;
  return { ...fresh, mode, enabled: d.enabled ?? true, tableId: d.tableId ?? null, signalTransitionKey: mode === "signal" ? d.signalTransitionKey : null, inputMapping: d.inputMapping ?? {}, runInput: d.runInput ?? {} };
}

/** The draft of a saved initiator. */
export function draftOfInvoker(i: Pick<InvokerInput, "kind" | "mode" | "config" | "inputMapping" | "signalTransitionKey" | "tableId" | "enabled">): InvokerDraft {
  const c = i.config ?? {};
  const extra = Object.fromEntries(Object.entries(c).filter(([k]) => !(OWNED as readonly string[]).includes(k)));
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    kind: i.kind,
    mode: i.mode,
    enabled: i.enabled ?? true,
    tableId: i.tableId ?? null,
    cron: typeof c.cron === "string" ? c.cron : "",
    eventType: typeof c.eventType === "string" ? c.eventType : "",
    columns: strs(c.columns),
    syncId: typeof c.syncId === "string" ? c.syncId : "",
    ops: strs(c.ops).filter((o): o is InflowOp => o === "inserted" || o === "updated"),
    signalTransitionKey: i.signalTransitionKey ?? null,
    correlationPath: typeof c.correlationPath === "string" ? c.correlationPath : "",
    inputMapping: i.inputMapping ?? {},
    runInput: typeof c.input === "object" && c.input !== null && !Array.isArray(c.input) ? (c.input as Record<string, unknown>) : {},
    extra,
  };
}

export type InvokerCtx = {
  /** The workflow's own table id (null for a standalone workflow): create_row_and_start writes to it and to nothing else (D). */
  boundTableId: string | null;
};

/**
 * A draft → the `InvokerInput`, or a message per field (`mode`, `tableId`, `cron`, `eventType`, `signalTransitionKey`,
 * `correlationPath`, `ops`, `inputMapping`). `tableId` is sent only where the kind and mode use it. With `ctx`,
 * create_row_and_start also needs a bound workflow and its own table (D refuses it otherwise, permanently, when it runs).
 * INTERFACE NOTES (02 is silent): D's row triggers and Inflow triggers do not require the workflow to be bound to their
 * table; what `inflow_event` × `create_row_and_start` means (the sync already wrote the row) is D's and E's to define.
 */
export function invokerInputFrom(d: InvokerDraft, ctx?: InvokerCtx): Result<InvokerInput, Record<string, string>> {
  const errors: Record<string, string> = {};
  if (!MODES_BY_KIND[d.kind].includes(d.mode)) errors.mode = `${KIND_LABEL[d.kind]} cannot ${MODE_LABEL[d.mode].toLowerCase()}`;
  const usesTable = needsTable(d.kind, d.mode);
  const tableId = usesTable ? (d.tableId ?? null) : null;
  if (usesTable && !tableId) errors.tableId = "Pick the table";
  if (ctx && d.mode === "create_row_and_start") {
    if (ctx.boundTableId === null) errors.mode = "Only a workflow bound to a table can create a row and start a run on it";
    else if (tableId !== ctx.boundTableId) errors.tableId = "It can only create rows in the workflow's own table";
  }

  const config: Record<string, unknown> = { ...(d.extra ?? {}) };
  if (d.kind === "schedule") {
    const cron = (d.cron ?? "").trim();
    if (!isValidCron(cron)) errors.cron = "Enter a 5-field cron expression (minute hour day month weekday), for example 0 9 * * 1-5";
    config.cron = cron;
  }
  if (d.kind === "event") {
    const eventType = (d.eventType ?? "").trim();
    if (eventType === "") errors.eventType = "Pick an event type";
    config.eventType = eventType;
  }
  if (d.kind === "row_updated" && (d.columns ?? []).length > 0) config.columns = [...new Set(d.columns)];
  if (d.kind === "inflow_event") {
    if ((d.syncId ?? "") !== "") config.syncId = d.syncId;
    const ops = [...new Set(d.ops ?? [])];
    if (ops.length > 0) config.ops = ops;
  }

  let signalTransitionKey: string | null = null;
  if (d.mode === "signal") {
    signalTransitionKey = (d.signalTransitionKey ?? "").trim() || null;
    if (!signalTransitionKey) errors.signalTransitionKey = "Pick the transition the signal fires";
    const path = (d.correlationPath ?? "").trim();
    if (path === "") errors.correlationPath = "Enter where the correlation key is in the payload, for example $.order_id";
    config.correlationPath = path;
  }

  if (d.mode === "create_row_and_start" && Object.keys(d.runInput ?? {}).length > 0) config.input = d.runInput;
  const inputMapping: Record<string, unknown> = {};
  for (const [k, v] of d.mode === "signal" ? [] : Object.entries(d.inputMapping ?? {})) {
    if (k.trim() === "") errors.inputMapping = "Name every mapped input field";
    else inputMapping[k] = v;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { kind: d.kind, mode: d.mode, config, inputMapping, signalTransitionKey, tableId, enabled: d.enabled ?? true } };
}

/** Message for an initiator kind that only makes sense with a table, shown next to the picker. */
export function tableHint(kind: InvokerKind, mode: InvokerMode): string {
  if (kind === "row_created") return "Starts a run for every new row of this table.";
  if (kind === "row_updated") return "Starts a run when a row of this table changes.";
  if (kind === "inflow_event") return mode === "create_row_and_start" ? "Fires when an Inflow sync writes to this table; creates a row in the workflow's own table from the event, then starts a run on it." : "Fires when an Inflow sync writes rows to this table.";
  return mode === "create_row_and_start" ? "A row is created in the workflow's own table from the payload, then a run starts on it." : "";
}

/**
 * The webhook URL to show: the one the server sent, else built from the platform URL (`<base>/v1/invokers/<id>/webhook`).
 * `null` when neither is known.
 */
export function webhookUrlOf(i: Pick<InvokerDTO, "id" | "webhookUrl">, platformUrl: string | undefined): string | null {
  if (i.webhookUrl) return i.webhookUrl;
  return platformUrl ? `${platformUrl.replace(/\/+$/, "")}/v1/invokers/${i.id}/webhook` : null;
}

/** A JSON object typed into a text field (schedule payload, manual defaults): `{}`/blank → `{}`, anything not an object is refused. */
export function jsonObjectFrom(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (text.trim() === "") return { ok: true, value: {} };
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return { ok: true, value: v as Record<string, unknown> };
  } catch {
    // falls through
  }
  return { ok: false, error: "Enter a JSON object, for example {\"region\": \"south\"}" };
}
