"use client";

import * as React from "react";
import { CheckIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { Popover, PopoverAnchor, PopoverContent } from "@wb/ui/components/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@wb/ui/components/command";
import type { GridEditor } from "./types";

export type CellEditorProps = {
  editor: GridEditor;
  /** Current value (from `editValue`/`accessor`). */
  value: unknown;
  /** A printable key that started the edit (replaces the value, Excel-style). */
  initialText?: string;
  onCommit: (value: unknown, move?: "down" | "right" | "left") => void;
  onCancel: () => void;
  /** The column header, so the editor is named "Edit cell: <header>". */
  label?: string;
};

function toText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

function parseText(kind: GridEditor["kind"], text: string): unknown {
  const t = text.trim();
  if (kind === "number") {
    if (t === "") return null;
    const n = Number(t.replace(/,/g, ""));
    return Number.isFinite(n) ? n : text;
  }
  if (kind === "date") return t === "" ? null : t.slice(0, 10);
  return text === "" ? null : text;
}

/** The in-cell editor: an input for text/number/date, a searchable list for select/member. */
export function CellEditor(props: CellEditorProps) {
  if (props.editor.kind === "custom") return <>{props.editor.render?.(props)}</>;
  if (props.editor.kind === "select" || props.editor.kind === "member") return <OptionEditor {...props} />;
  return <InputEditor {...props} />;
}

function InputEditor({ editor, value, initialText, onCommit, onCancel, label }: CellEditorProps) {
  const ref = React.useRef<HTMLInputElement>(null);
  const done = React.useRef(false);
  const initial = initialText ?? (editor.kind === "date" ? toText(value).slice(0, 10) : toText(value));

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    if (initialText === undefined && editor.kind !== "date") el.select();
    else if (editor.kind !== "date") el.setSelectionRange(el.value.length, el.value.length);
  }, [initialText, editor.kind]);

  const commit = (move?: "down" | "right" | "left") => {
    if (done.current) return;
    done.current = true;
    onCommit(parseText(editor.kind, ref.current?.value ?? ""), move);
  };

  return (
    <input
      ref={ref}
      type={editor.kind === "date" ? "date" : "text"}
      inputMode={editor.kind === "number" ? "decimal" : undefined}
      defaultValue={initial}
      placeholder={editor.placeholder}
      aria-label={label ? `Edit cell: ${label}` : "Edit cell"}
      className={cn(
        "absolute inset-0 z-10 h-full w-full border-2 border-primary bg-background px-[7px] text-base outline-none md:text-sm",
        editor.kind === "number" && "text-right tabular-nums",
      )}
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

function OptionEditor({ editor, value, onCommit, onCancel }: CellEditorProps) {
  const current = toText(value);
  const done = React.useRef(false);
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open && !done.current) {
          done.current = true;
          onCancel();
        }
      }}
    >
      <PopoverAnchor asChild>
        <div className="absolute inset-0 z-10 border-2 border-primary" />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={2}
        className="w-64 p-0"
        onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <Command>
          <CommandInput placeholder={editor.kind === "member" ? "Search people…" : "Search…"} className="h-8" />
          {/* a floor, so a side with little room overflows and the popover flips to the roomier side; the cap only applies after that */}
<CommandList className="max-h-[min(16rem,max(10rem,calc(var(--radix-popover-content-available-height)-3rem)))]">
            <CommandEmpty>No matches</CommandEmpty>
            <CommandGroup>
              <CommandItem
                value="__clear__"
                keywords={["clear", "none", "empty"]}
                onSelect={() => {
                  done.current = true;
                  onCommit(null, "down");
                }}
                className="text-muted-foreground"
              >
                <span className="size-3.5" />
                Clear
              </CommandItem>
              {(editor.options ?? []).map((o) => (
                <CommandItem
                  key={o.value}
                  value={`${o.label} ${o.value}`}
                  keywords={o.keywords}
                  onSelect={() => {
                    done.current = true;
                    onCommit(o.value, "down");
                  }}
                >
                  <CheckIcon className={cn("size-3.5", o.value === current ? "opacity-100" : "opacity-0")} />
                  {o.icon}
                  <span className="truncate">{o.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
