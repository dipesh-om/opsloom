"use client";

import * as React from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";

/**
 * A form section drawn as one row the person can open (spec "Form sections that start collapsed"). The body is hidden,
 * never unmounted: its fields stay registered, so defaults, prefills, computed values and validation behave as if it were open.
 */
export function CollapsedSection({ id, label, open, onToggle, children }: { id: string; label: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <div className="space-y-3">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        className="flex w-full items-center gap-2 rounded-md border px-3 py-2 text-left text-sm font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {open ? <ChevronDownIcon className="size-4 shrink-0" aria-hidden /> : <ChevronRightIcon className="size-4 shrink-0" aria-hidden />}
        {label}
      </button>
      <div id={id} hidden={!open} className="space-y-3">
        {children}
      </div>
    </div>
  );
}
