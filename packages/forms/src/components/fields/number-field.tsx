"use client";

import * as React from "react";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";
import { currencySymbol, dash, formatCurrency, readCls, controlA11y } from "./shared";
import { fieldRules } from "../../logic/types";
import type { FieldWidgetProps } from "../types";

/** number, currency. Stores a JS number (null when empty); keeps a partial entry like "12." while typing. */
export function NumberField({ field, value, onChange, onBlur, error, mode, required, describedBy, id }: FieldWidgetProps) {
  const currency = fieldRules(field).currency ?? "INR";
  const [draft, setDraft] = React.useState<string | null>(null);

  if (mode === "read") {
    return <p className={cn(readCls, "tabular-nums")}>{field.type === "currency" ? formatCurrency(value, currency) : dash(value)}</p>;
  }

  const shown = draft ?? (value === null || value === undefined ? "" : String(value));
  const symbol = field.type === "currency" ? currencySymbol(currency) : null;

  return (
    <div className="relative">
      {symbol && (
        <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-sm text-muted-foreground">
          {symbol}
        </span>
      )}
      <Input
        id={id}
        inputMode={fieldRules(field).integer ? "numeric" : "decimal"}
        className={cn("tabular-nums", symbol && "pl-7")}
        placeholder={field.placeholder}
        value={shown}
        readOnly={field.read_only}
        {...controlA11y({ error, required, describedBy })}
        onBlur={() => {
          setDraft(null);
          onBlur?.();
        }}
        onChange={(e) => {
          const raw = e.target.value.replace(/,/g, "");
          if (raw.trim() === "") {
            setDraft(null);
            onChange(null);
          } else if (/^-?\d+(\.\d*)?$/.test(raw.trim())) {
            // "12." is still the number 12; keep the typed text until blur.
            setDraft(raw);
            onChange(Number(raw));
          } else {
            // Keep what the user typed ("12.", "-", "abc"); the validator reports "Must be a number".
            setDraft(raw);
            onChange(raw);
          }
        }}
      />
    </div>
  );
}
