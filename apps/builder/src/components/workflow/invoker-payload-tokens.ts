import type { TypeSchema } from "@wb/types";

/**
 * The `{{payload.…}}` tokens an initiator's mapping (run input, row values, a row's run input) can really read. The invoke job renders
 * the mapping over `{payload}` (server `invoke.handler.ts`, `renderMapping(inputMapping, { payload })`), and what the payload holds
 * depends on the kind:
 * - a row or Inflow trigger: `{row, rowId, tableId, changedColumns, origin}` (`row-events.consumer.ts` `RowInvokePayload`; `row` is every column);
 * - a webhook: the posted body, typed by `config.inputSchema`; an event initiator: the event's payload, typed by the event type;
 * - a schedule: `config.payload` (baseline `private.schedule_invoker`);
 * - a manual initiator renders no mapping, so it offers nothing.
 * Only keys a `{{path}}` token and the dotted path reader (`resolvePath`) can address are offered, to `MAX_DEPTH` levels.
 */
export type PayloadSource = {
  kind: string;
  /** The row triggers' table columns. */
  columns?: { key: string; deletedAt: string | null }[];
  /** A webhook's `inputSchema`, or the event type's payload schema. */
  schema?: TypeSchema | null;
  /** A schedule's `config.payload`. */
  schedulePayload?: unknown;
};

const MAX_DEPTH = 3;
const ROW_KINDS = new Set(["row_created", "row_updated", "inflow_event"]);
// a `{{path}}` token only matches [A-Za-z0-9_.$] (packages/forms TEMPLATE_TOKEN), so a key with a hyphen or space cannot be written as one
const ADDRESSABLE = /^[A-Za-z0-9_]+$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function payloadTokens(src: PayloadSource): string[] {
  if (ROW_KINDS.has(src.kind)) {
    const row = (src.columns ?? []).filter((c) => c.deletedAt === null && ADDRESSABLE.test(c.key)).map((c) => `{{payload.row.${c.key}}}`);
    return [...row, "{{payload.rowId}}", "{{payload.tableId}}", "{{payload.changedColumns}}", "{{payload.origin}}"];
  }
  if (src.kind === "webhook" || src.kind === "event") return src.schema ? fromSchema(src.schema, "payload", 1) : [];
  if (src.kind === "schedule") return isObject(src.schedulePayload) ? fromValue(src.schedulePayload, "payload", 1) : [];
  return [];
}

function fromSchema(s: TypeSchema, prefix: string, depth: number): string[] {
  const out: string[] = [];
  for (const [k, child] of Object.entries(s.properties ?? {})) {
    if (!ADDRESSABLE.test(k)) continue;
    out.push(`{{${prefix}.${k}}}`);
    if (depth < MAX_DEPTH) out.push(...fromSchema(child, `${prefix}.${k}`, depth + 1));
  }
  return out;
}

function fromValue(v: Record<string, unknown>, prefix: string, depth: number): string[] {
  const out: string[] = [];
  for (const [k, child] of Object.entries(v)) {
    if (!ADDRESSABLE.test(k)) continue;
    out.push(`{{${prefix}.${k}}}`);
    if (depth < MAX_DEPTH && isObject(child)) out.push(...fromValue(child, `${prefix}.${k}`, depth + 1));
  }
  return out;
}
