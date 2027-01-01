"use client";

import * as React from "react";
import { Popover, PopoverAnchor, PopoverContent } from "@wb/ui/components/popover";

/**
 * The popover every list-like editor sits in: an outline over the cell, the panel under it. Clicking away calls
 * `onDismiss` (each editor decides whether that commits or cancels); Escape calls `onEscape` instead (always a cancel:
 * Radix would otherwise report it as a dismissal, which commits). Keys typed inside never reach the grid.
 *
 * `onDismiss` returns `false` when it could not act yet (a file upload is still running): the popover stays open and a
 * later click-away or Escape works again, instead of the editor being stuck.
 */
export function EditorPopover({
  onDismiss,
  onEscape,
  width = "w-64",
  children,
}: {
  onDismiss: () => boolean | void;
  onEscape: () => void;
  width?: string;
  children: React.ReactNode;
}) {
  const done = React.useRef(false);
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open && !done.current) {
          done.current = true;
          if (onDismiss() === false) done.current = false;
        }
      }}
    >
      <PopoverAnchor asChild>
        <div className="absolute inset-0 z-10 border-2 border-primary" />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={2}
        className={`${width} p-0`}
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          if (done.current) return;
          done.current = true;
          onEscape();
        }}
        onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
