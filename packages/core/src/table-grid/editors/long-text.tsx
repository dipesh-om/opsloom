"use client";

import * as React from "react";
import type { CellEditorProps } from "@wb/ui/blocks/data-grid";
import { EditorPopover } from "./shell";

/** Textarea in a popover. Enter or Ctrl+Enter commits, Shift+Enter is a new line, Escape cancels, clicking away commits. */
export function LongTextEditor({ value, initialText, onCommit, onCancel, label }: CellEditorProps) {
  const ref = React.useRef<HTMLTextAreaElement>(null);
  const done = React.useRef(false);
  const initial = initialText ?? (typeof value === "string" ? value : "");
  const commit = (move?: "down") => {
    if (done.current) return;
    done.current = true;
    const text = ref.current?.value ?? "";
    onCommit(text === "" ? null : text, move);
  };
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    <EditorPopover width="w-80" onDismiss={() => commit()} onEscape={onCancel}>
      <textarea
        ref={ref}
        aria-label={label ? `Edit cell: ${label}` : "Edit cell"}
        defaultValue={initial}
        rows={5}
        className="block w-full resize-y rounded-md bg-background p-2 text-base outline-none md:text-sm"
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            commit("down");
          }
        }}
      />
    </EditorPopover>
  );
}
