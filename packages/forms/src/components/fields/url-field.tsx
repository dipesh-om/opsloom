"use client";

import { ExternalLinkIcon, LinkIcon } from "lucide-react";
import { Input } from "@wb/ui/components/input";
import { cn } from "@wb/ui/lib/utils";
import { dash, readCls, controlA11y } from "./shared";
import type { FieldWidgetProps } from "../types";

/** url: http(s) link; read mode opens it in a new tab. */
export function UrlField({ field, value, onChange, onBlur, error, mode, required, describedBy, id }: FieldWidgetProps) {
  const str = typeof value === "string" ? value : "";
  if (mode === "read") {
    return /^https?:\/\//i.test(str) ? (
      <a href={str} target="_blank" rel="noreferrer noopener" className={cn(readCls, "flex items-center gap-1 text-primary hover:underline")}>
        <span className="truncate">{str.replace(/^https?:\/\//i, "")}</span>
        <ExternalLinkIcon className="size-3 shrink-0" />
      </a>
    ) : (
      <p className={readCls}>{dash(str)}</p>
    );
  }
  return (
    <div className="relative">
      <LinkIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        id={id}
        type="url"
        inputMode="url"
        className="pl-8"
        placeholder={field.placeholder ?? "https://"}
        value={str}
        readOnly={field.read_only}
        {...controlA11y({ error, required, describedBy })}
        onBlur={() => {
          const t = str.trim();
          if (!field.read_only && t && t !== str) onChange(t);
          onBlur?.();
        }}
        onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
      />
    </div>
  );
}
