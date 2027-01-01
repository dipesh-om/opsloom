"use client";

import * as React from "react";
import { cn } from "@wb/ui/lib/utils";
import type { CellEditorProps } from "@wb/ui/blocks/data-grid";
import { isoToLocalInput, localInputToIso } from "../cell-save";

/** Date and time in the browser's zone; the committed value is an ISO instant in UTC. */
export function DateTimeEditor({ value, onCommit, onCancel, label }: CellEditorProps) {
  const ref = React.useRef<HTMLInputElement>(null);
  const done = React.useRef(false);
  React.useEffect(() => ref.current?.focus(), []);
  const original = typeof value === "string" ? value : null;
  const commit = (move?: "down" | "right" | "left") => {
    if (done.current) return;
    done.current = true;
    const el = ref.current;
    // A half-typed date reads as "" but is not a deliberate clear
    if (el && el.value === "" && el.validity.badInput) return onCancel();
    const text = el?.value ?? "";
    // Untouched (the input shows minutes only): hand back the stored instant, seconds and all
    if (original && text === isoToLocalInput(original)) return onCommit(original, move);
    onCommit(localInputToIso(text), move);
  };
  return (
    <input
      ref={ref}
      type="datetime-local"
      aria-label={label ? `Edit cell: ${label}` : "Edit cell"}
      defaultValue={isoToLocalInput(typeof value === "string" ? value : null)}
      className={cn("absolute inset-0 z-10 h-full w-full border-2 border-primary bg-background px-[7px] text-base outline-none md:text-sm")}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          commit("down");
        } else if (e.key === "Tab") {
          e.preventDefault();
          commit(e.shiftKey ? "left" : "right");
        } else if (e.key === "Escape") {
          e.preventDefault();
          done.current = true;
          onCancel();
        }
      }}
      onBlur={() => commit()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}
