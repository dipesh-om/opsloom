"use client";

import { PhoneIcon } from "lucide-react";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";
import { formatPhone as formatPhoneText, normalizePhone } from "../../logic/evaluate";
import { dash, readCls, controlA11y } from "./shared";
import { fieldRules } from "../../logic/types";
import type { FieldWidgetProps } from "../types";

const DIAL: Record<string, string> = { IN: "+91", US: "+1", CA: "+1", GB: "+44", AE: "+971", SG: "+65", AU: "+61", DE: "+49", FR: "+33" };

/** Readable form of a stored phone ("+919000000008" → "+91 90000 00008" for Indian numbers). */
export function formatPhone(v: unknown): string {
  return formatPhoneText(v) || dash(v);
}

/**
 * phone: free text while typing; on blur a valid number is normalised (digits, leading + kept) and, when
 * rules.default_country is set and no country code was typed, the dial code is added (the server stores the
 * same normalised form, so `unique` compares like with like).
 */
export function PhoneField({ field, value, onChange, onBlur, error, mode, required, describedBy, id }: FieldWidgetProps) {
  const str = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  if (mode === "read") {
    return str ? (
      <a href={`tel:${str}`} className={cn(readCls, "block tabular-nums hover:underline")}>
        {formatPhone(str)}
      </a>
    ) : (
      <p className={readCls}>{dash(null)}</p>
    );
  }
  const dial = DIAL[(fieldRules(field).default_country ?? "").toUpperCase()];
  return (
    <div className="relative">
      <PhoneIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        id={id}
        type="tel"
        inputMode="tel"
        autoComplete="tel"
        className="pl-8 tabular-nums"
        placeholder={field.placeholder ?? (dial ? `${dial} 90000 00008` : "+1 555 010 0000")}
        value={str}
        readOnly={field.read_only}
        {...controlA11y({ error, required, describedBy })}
        onBlur={() => {
          const norm = field.read_only ? null : normalizePhone(str);
          if (norm) {
            const digits = norm.replace(/^\+/, "");
            const next = !norm.startsWith("+") && dial && digits.length <= 10 ? `${dial}${digits}` : norm;
            if (next !== str) onChange(next);
          }
          onBlur?.();
        }}
        onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
      />
    </div>
  );
}
