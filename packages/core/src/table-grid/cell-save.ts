// Pure helpers of inline cell saving: the server's row-write errors as per-cell messages, and the small parsers
// the editors share. No React, no network.
import { PlatformHttpError, type ColumnDTO, type LinkRef, type ListRowsResult, type RowDTO, isRecord } from "@wb/types";

export type CellErrorKind = "invalid" | "conflict" | "read_only" | "locked" | "schema" | "other";
export interface CellError {
  kind: CellErrorKind;
  message: string;
  /** `version_conflict`: the row as it is on the server now. */
  current?: RowDTO;
}


/**
 * Maps a failed `PATCH /v1/tables/:id/rows/:rowId` to what one cell shows. `invalid_values` (details `{errors}` by
 * column key) yields that column's message; `version_conflict` (details `{current}`) carries the current row. Any other
 * failure is `other` with the server's message. `null` only when there is no error at all.
 */
export function cellErrorFrom(err: unknown, columnKey: string): CellError | null {
  if (err === null || err === undefined) return null;
  if (!(err instanceof PlatformHttpError)) return { kind: "other", message: err instanceof Error ? err.message : "Could not save" };
  const details = isRecord(err.details) ? err.details : {};
  switch (err.code) {
    case "invalid_values": {
      const errors = isRecord(details.errors) ? details.errors : {};
      const own = errors[columnKey];
      const any = Object.values(errors).find((v) => typeof v === "string");
      return { kind: "invalid", message: typeof own === "string" ? own : typeof any === "string" ? any : err.message };
    }
    case "version_conflict":
      return { kind: "conflict", message: "Changed by someone else", current: isRecord(details.current) ? (details.current as unknown as RowDTO) : undefined };
    case "column_read_only":
      return { kind: "read_only", message: "Read-only for your role" };
    case "state_locked":
      return { kind: "locked", message: "Locked in the current state" };
    case "schema_changed":
      return { kind: "schema", message: "Columns changed, try again" };
    case "file_too_large":
    case "mime_not_allowed":
      return { kind: "invalid", message: err.message };
    default:
      return { kind: "other", message: err.message };
  }
}

/** `1,234.5` → 1234.5; blank → null; anything else that is not a number → undefined (the caller keeps the text). */
export function parseNumberInput(text: string): number | null | undefined {
  const t = text.trim();
  if (t === "") return null;
  if (!/^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?$/.test(t) || !/\d/.test(t)) return undefined;
  const n = Number(t.replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** `YYYY-MM-DDTHH:mm` (a datetime-local value, the browser's zone) → ISO UTC; blank or invalid → null. */
export function localInputToIso(local: string): string | null {
  if (!local) return null;
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** An ISO instant → the `YYYY-MM-DDTHH:mm` a datetime-local input shows in the browser's zone. */
export function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * A refetched page set must not roll a row back: when the cache already holds a row with a higher version (a save
 * finished while the list request was in flight), that row is kept.
 */
export function keepNewerRows<T extends { pages: ListRowsResult[] }>(old: T | undefined, next: T): T {
  if (!old) return next;
  const newest = new Map<string, RowDTO>();
  for (const page of old.pages) for (const r of page.rows) newest.set(r.id, r);
  let changed = false;
  const pages = next.pages.map((page) => {
    let touched = false;
    const rows = page.rows.map((r) => {
      const cached = newest.get(r.id);
      if (cached && cached.version > r.version) {
        touched = true;
        return cached;
      }
      return r;
    });
    if (!touched) return page;
    changed = true;
    return { ...page, rows };
  });
  return changed ? { ...next, pages } : next;
}

/** The wire value of a cell: a link is sent as the target row's id. */
export function toWire(col: Pick<ColumnDTO, "type">, value: unknown): unknown {
  return col.type === "link" ? ((value as LinkRef | null)?.id ?? null) : value;
}

/** Nothing entered: null, blank text, an empty list. `false` and `0` are values. */
export function isEmptyValue(v: unknown): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

/** A failed row create: messages by column key (or form field path), plus one for what belongs to no field. */
export interface CreateErrors {
  fields: Record<string, string>;
  message: string | null;
  /** The server's error code (`schema_changed`, `invalid_values`, …); absent for a non-HTTP failure. */
  code?: string;
}

/**
 * Maps a failed `POST /v1/tables/:id/rows`. `invalid_values` (details `{errors}` by column key) and `invalid_form`
 * (by field path) give per-field messages; the server's `_value` key (an error it could not attribute to a column)
 * and every other failure become the form-level message.
 */
export function createErrorsFrom(err: unknown): CreateErrors {
  if (!(err instanceof PlatformHttpError)) return { fields: {}, message: err instanceof Error ? err.message : "Could not create the row" };
  if (err.code === "invalid_values" || err.code === "invalid_form") {
    const details = isRecord(err.details) ? err.details : {};
    const errors = isRecord(details.errors) ? details.errors : {};
    const fields: Record<string, string> = {};
    let message: string | null = null;
    for (const [k, v] of Object.entries(errors)) {
      if (typeof v !== "string") continue;
      if (k === "_value") message = v;
      else fields[k] = v;
    }
    return { fields, message: Object.keys(fields).length === 0 && message === null ? err.message : message, code: err.code };
  }
  if (err.code === "schema_changed") return { fields: {}, message: "Columns changed, try again", code: err.code };
  return { fields: {}, message: err.message, code: err.code };
}
