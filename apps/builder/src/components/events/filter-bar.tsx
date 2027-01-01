"use client";

import { CommitInput } from "@wb/ui/blocks/commit-input";
import { filterToApply } from "./text-filter.ts";

/** A text filter that is applied on Enter or when it loses focus (one request per edit, not per keystroke). */
export function TextFilter({ label, value, onCommit, placeholder, className, mono }: { label: string; value: string; onCommit: (v: string) => void; placeholder?: string; className?: string; mono?: boolean }) {
  return (
    <CommitInput
      aria-label={label}
      placeholder={placeholder ?? label}
      value={value}
      className={`h-7 text-xs md:text-xs ${mono ? "font-mono" : ""} ${className ?? "w-48"}`}
      onCommit={(text) => {
        const v = filterToApply(text, value);
        if (v !== null) onCommit(v);
      }}
    />
  );
}
