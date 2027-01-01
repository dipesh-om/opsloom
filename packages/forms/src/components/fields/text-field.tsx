"use client";

import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import { dash, readCls, controlA11y } from "./shared";
import type { FieldWidgetProps } from "../types";

/** text, textarea, email */
export function TextField({ field, value, onChange, onBlur, error, mode, required, describedBy, id }: FieldWidgetProps) {
  const str = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  if (mode === "read") return <p className={`${readCls} whitespace-pre-wrap`}>{dash(str)}</p>;

  if (field.type === "textarea") {
    return (
      <Textarea
        id={id}
        rows={3}
        className="min-h-16"
        placeholder={field.placeholder}
        value={str}
        readOnly={field.read_only}
        {...controlA11y({ error, required, describedBy })}
        onBlur={onBlur}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <Input
      id={id}
      type={field.type === "email" ? "email" : "text"}
      autoComplete={field.type === "email" ? "email" : undefined}
      placeholder={field.placeholder}
      value={str}
      readOnly={field.read_only}
      {...controlA11y({ error, required, describedBy })}
      onBlur={onBlur}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
