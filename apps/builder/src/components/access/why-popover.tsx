"use client";

import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";

/** A small "why?" button that opens the server's explanation (plain text). Nothing when there is none. */
export function WhyPopover({ text, label }: { text: string | null; label: string }) {
  if (!text) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`Why ${label}`} className="ml-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
          why?
        </button>
      </PopoverTrigger>
      <PopoverContent className="text-sm" data-testid="why-text">
        {text}
      </PopoverContent>
    </Popover>
  );
}
