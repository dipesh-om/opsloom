import { locationSummary, type ActivityItem, type ColumnDTO, type LocationValue } from "@wb/types";

// Pure parts of the Activity feed: line 1 of every entry ("<actor> <what they did> at <time>") and the lines of a change.

/** A piece of line 1; `strong` pieces are the names and values the eye should find. */
export type Seg = { text: string; strong?: boolean };
export type HeadlineCtx = { label(columnKey: string): string; nameOf(userId: string): string };

const s = (text: string): Seg => ({ text });
const b = (text: string): Seg => ({ text, strong: true });

/** Line 1 without the time: the actor and what they did. The time is added by `lineOne`. */
export function headline(item: ActivityItem, ctx: HeadlineCtx): Seg[] {
  const d = item.data;
  const actor = b(item.actorName ?? (item.kind === "inflow" ? "Import" : "System"));
  const userNames = (ids: unknown) => (Array.isArray(ids) ? (ids as string[]).map((u) => ctx.nameOf(u)).join(", ") : "");
  switch (item.kind) {
    case "created":
      return [actor, s(" created this record")];
    case "edit":
    case "workflow_write":
      return [actor, s(" updated")];
    case "inflow":
      return d.syncName ? [actor, s(" synced from "), b(String(d.syncName))] : [actor, s(" updated")];
    case "transition":
      return [actor, s(" moved "), ...(d.from ? [s("from "), b(String(d.from)), s(" ")] : []), s("to "), b(String(d.to ?? ""))];
    case "assignment": {
      const added = userNames(d.added);
      const removed = userNames(d.removed);
      const scope = typeof d.statusColumnKey === "string" ? ctx.label(d.statusColumnKey) : "";
      return [actor, ...(added ? [s(" assigned "), b(added)] : []), ...(added && removed ? [s(" and")] : []), ...(removed ? [s(" unassigned "), b(removed)] : []), ...(scope ? [s(` on ${scope}`)] : [])];
    }
    case "comment":
    case "note":
      return [actor, s(` ${d.deleted === true ? `deleted a ${item.kind}` : item.kind === "note" ? "added a note" : "commented"}${d.editedAt ? " (edited)" : ""}`)];
    case "attachment":
      return [actor, s(" attached "), b(String(d.name ?? "a file"))];
    case "integration":
      return [actor, s(" called "), b(`${String(d.connectorKey ?? "")}.${String(d.operationKey ?? "")}`), s(d.ok ? " successfully" : ` and it failed${d.statusCode ? ` (${String(d.statusCode)})` : ""}`)];
  }
}

/** Line 1 as text: every kind ends the same way, "... at <time>". */
export function lineOne(segs: readonly Seg[], time: string): string {
  return `${segs.map((x) => x.text).join("")} at ${time}`;
}

export type Change = { column: string; old?: unknown; new?: unknown };
export type ChangeLine = { label: string; from: string; to: string };

const MAX_VALUE = 80;
const clip = (t: string) => (t.length > MAX_VALUE ? `${t.slice(0, MAX_VALUE - 1)}…` : t);

/** How a value reads when its column is not known: empty, text, a list, a linked row's title, or JSON as the last resort. */
function rawText(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map((x) => (typeof x === "object" && x ? ((x as { name?: string; title?: string }).name ?? (x as { title?: string }).title ?? JSON.stringify(x)) : String(x))).join(", ");
  if (typeof v === "object" && v !== null && "lat" in v && "lng" in v && "captured_at" in v) return locationSummary(v as LocationValue); // a location, never raw JSON
  if (typeof v === "object" && v !== null) return (v as { title?: string }).title ?? JSON.stringify(v);
  return String(v);
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/**
 * One line per changed field. A value is shown the way the record shows it (`format` is `plainText` with the full column);
 * a column the reader has no definition for, or a value the formatter cannot read, falls back to the plain text. Empty is "empty".
 */
export function changeLines(changes: readonly Change[], columns: readonly ColumnDTO[], format: (col: ColumnDTO, value: unknown) => string): ChangeLine[] {
  return changes.map((c) => {
    const col = columns.find((x) => x.key === c.column);
    const side = (v: unknown) => {
      if (col?.type === "checkbox") return v === true ? "Yes" : "No"; // as the Details panel reads it, never set included
      if (isEmpty(v)) return "empty";
      if (col) {
        try {
          return clip(format(col, v) || "empty");
        } catch {
          /* a stored form the formatter does not know: the plain text below */
        }
      }
      return clip(rawText(v) || "empty");
    };
    return { label: col?.label ?? c.column, from: side(c.old), to: side(c.new) };
  });
}
