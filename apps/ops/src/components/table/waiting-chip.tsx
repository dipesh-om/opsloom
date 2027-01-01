"use client";

import { XIcon } from "lucide-react";

/** The "Waiting on me" chip of the filter bar, with a control to clear it (the same look as the filter chips). */
export function WaitingChip({ onClear }: { onClear(): void }) {
  return (
    <span data-testid="waiting-chip" className="inline-flex h-7 items-center gap-1 rounded-full border bg-secondary pl-2.5 text-xs font-medium text-secondary-foreground pointer-coarse:h-11">
      Waiting on me
      <button
        type="button"
        aria-label="Clear Waiting on me filter"
        className="mr-0.5 inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-accent pointer-coarse:size-10"
        onClick={onClear}
      >
        <XIcon className="size-3.5" />
      </button>
    </span>
  );
}
