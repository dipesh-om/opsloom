"use client";

import * as React from "react";
import { cn } from "@wb/ui/lib/utils";
import type { CellEditorProps } from "@wb/ui/blocks/data-grid";
import { parseNumberInput } from "../cell-save";

/**
 * Number and currency. `1,234.5` is accepted; anything else that is not a plain number (`12,34`, `0x1F`, `1e5`) keeps
 * the typed text, says "Not a number" and sends nothing. Clicking away from bad text cancels; Escape always cancels.
 */
export function NumberEditor({ value, initialText, onCommit, onCancel, label }: CellEditorProps) {
  const ref = React.useRef<HTMLInputElement>(null);
  const done = React.useRef(false);
  const [bad, setBad] = React.useState(false);
  const initial = initialText ?? (typeof value === "number" ? String(value) : "");

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    if (initialText === undefined) el.select();
    else el.setSelectionRange(el.value.length, el.value.length);
  }, [initialText]);

  const commit = (move?: "down" | "right" | "left") => {
    if (done.current) return;
    const parsed = parseNumberInput(ref.current?.value ?? "");
    if (parsed === undefined) {
      setBad(true);
      return;
    }
    done.current = true;
    onCommit(parsed, move);
  };

  return (
    <>
      <input
        ref={ref}
        inputMode="decimal"
        aria-label={label ? `Edit cell: ${label}` : "Edit cell"}
        aria-invalid={bad || undefined}
        defaultValue={initial}
        className={cn("absolute inset-0 z-10 h-full w-full border-2 bg-background px-[7px] text-right text-base tabular-nums outline-none md:text-sm", bad ? "border-destructive" : "border-primary")}
        onChange={() => setBad(false)}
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
        onBlur={() => {
          if (done.current) return;
          if (parseNumberInput(ref.current?.value ?? "") === undefined) {
            done.current = true;
            onCancel();
          } else commit();
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      />
      {bad && (
        <div role="alert" className="absolute top-full right-0 z-20 rounded-sm border bg-popover px-2 py-1 text-xs text-destructive shadow-md">
          Not a number
        </div>
      )}
    </>
  );
}
