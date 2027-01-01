"use client";

import { SigmaIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { dash, readCls } from "./shared";
import type { FieldWidgetProps } from "../types";

function show(v: unknown): string {
  if (typeof v === "number") return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 6 }).format(v);
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return dash(v);
}

/** computed: the live value of rules.expression or rules.function (FormRenderer passes the overlaid value). Never editable. */
export function ComputedField({ value, mode, id }: FieldWidgetProps) {
  if (mode === "read") return <p className={cn(readCls, "tabular-nums")}>{show(value)}</p>;
  return (
    <div
      id={id}
      role="status"
      aria-live="polite"
      data-computed
      className="flex h-8 items-center gap-2 rounded-md border border-dashed bg-muted/40 px-2.5 text-sm tabular-nums"
      title="Calculated automatically"
    >
      <SigmaIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className={cn("truncate", (value === null || value === undefined) && "text-muted-foreground")}>{show(value)}</span>
    </div>
  );
}
