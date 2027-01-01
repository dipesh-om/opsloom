"use client";

import { formatDateTime as formatInstant } from "@wb/core/format";
import { Input } from "@wb/ui/components/input";
import { parseDateTime } from "../../logic/evaluate";
import { dash, readCls, controlA11y } from "./shared";
import { fieldRules } from "../../logic/types";
import type { FieldWidgetProps } from "../types";

const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");

/** ISO (any zone; none = UTC, as the server reads it) → the browser-local "YYYY-MM-DDTHH:mm" of <input type=datetime-local>. */
export function isoToLocalInput(v: unknown): string {
  if (typeof v !== "string" || !v) return "";
  const ms = parseDateTime(v.trim());
  if (ms === null) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "YYYY-MM-DDTHH:mm" in the browser's zone → ISO with the local offset ("2026-09-27T10:30:00+05:30"). */
export function localInputToIso(local: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  if (Number.isNaN(d.getTime())) return null;
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00${sign}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
}

export function formatDateTime(v: unknown): string {
  if (typeof v !== "string" || !v) return dash(v);
  const ms = parseDateTime(v.trim());
  if (ms === null) return v;
  return formatInstant(new Date(ms).toISOString());
}

/** datetime: stored as ISO 8601 with the browser's offset; min/max ("now" or ISO) limit the picker. */
export function DateTimeField({ field, value, onChange, onBlur, error, mode, required, describedBy, id }: FieldWidgetProps) {
  if (mode === "read") return <p className={readCls}>{formatDateTime(value)}</p>;
  const bound = (b: unknown) => (b === "now" ? isoToLocalInput(new Date().toISOString()) : isoToLocalInput(b)) || undefined;
  return (
    <Input
      id={id}
      type="datetime-local"
      className="tabular-nums"
      value={isoToLocalInput(value)}
      min={bound(fieldRules(field).min)}
      max={bound(fieldRules(field).max)}
      readOnly={field.read_only}
      {...controlA11y({ error, required, describedBy })}
      onBlur={onBlur}
      onChange={(e) => onChange(e.target.value ? localInputToIso(e.target.value) : null)}
    />
  );
}
