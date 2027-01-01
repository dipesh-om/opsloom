"use client";

import * as React from "react";
import { CheckIcon } from "lucide-react";
import type { SelectOption } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import type { CellEditorProps } from "@wb/ui/blocks/data-grid";
import { Button } from "@wb/ui/components/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@wb/ui/components/command";
import { EditorPopover } from "./shell";

/** Searchable checklist. Click or Enter toggles; Ctrl/Cmd+Enter or Done saves; Escape cancels; clicking away saves. */
export function MultiSelectEditor({ options, value, onCommit, onCancel }: CellEditorProps & { options: SelectOption[] }) {
  const [picked, setPicked] = React.useState<string[]>(Array.isArray(value) ? (value as string[]) : []);
  const done = React.useRef(false);
  const commit = () => {
    if (done.current) return;
    done.current = true;
    onCommit(picked.length ? picked : null, "down");
  };
  const toggle = (v: string) => setPicked((p) => (p.includes(v) ? p.filter((x) => x !== v) : [...p, v]));
  return (
    <EditorPopover onDismiss={commit} onEscape={onCancel}>
      <Command
        onKeyDownCapture={(e) => {
          // Enter toggles the highlighted item (cmdk); Ctrl/Cmd+Enter or Done saves
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            commit();
          }
        }}
      >
        <CommandInput placeholder="Search…" className="h-8" />
        {/* a floor, so a side with little room overflows and the popover flips to the roomier side; the cap only applies after that */}
<CommandList className="max-h-[min(16rem,max(10rem,calc(var(--radix-popover-content-available-height)-3rem)))]">
          <CommandEmpty>No matches</CommandEmpty>
          <CommandGroup>
            {options.map((o) => (
              <CommandItem key={o.value} value={`${o.label} ${o.value}`} onSelect={() => toggle(o.value)}>
                <CheckIcon className={cn("size-3.5", picked.includes(o.value) ? "opacity-100" : "opacity-0")} />
                <span className="truncate">{o.label}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
      <div className="flex justify-end border-t p-1.5">
        <Button size="xs" onClick={commit}>
          Done
        </Button>
      </div>
    </EditorPopover>
  );
}
