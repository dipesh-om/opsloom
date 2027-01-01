"use client";

import { Input } from "@wb/ui/components/input";
import { controlA11y, dash, readCls } from "./shared";
import type { FieldWidgetProps } from "../types";

/** date (ISO "YYYY-MM-DD"): the browser's native date input. */
export function DateField({ field, value, onChange, onBlur, error, mode, required, describedBy, id }: FieldWidgetProps) {
  const str = typeof value === "string" ? value : "";
  if (mode === "read") return <p className={readCls}>{dash(str)}</p>;
  return (
    <Input
      id={id}
      type="date"
      className="tabular-nums"
      value={str}
      readOnly={field.read_only}
      {...controlA11y({ error, required, describedBy })}
      onBlur={onBlur}
      onChange={(e) => onChange(e.target.value || null)}
    />
  );
}
