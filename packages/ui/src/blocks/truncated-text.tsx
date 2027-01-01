"use client";

import * as React from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../components/tooltip";
import { isTruncated, truncatedTextAffordances } from "../lib/table-contract";
import { cn } from "../lib/utils";

/**
 * Single-line text that truncates (DESIGN.md §4.2). The full text shows in a Tooltip only when it is cut off, on hover
 * and on keyboard focus; the element is focusable only then, so it never adds a tab stop for text that fits.
 * Replaces `title=` on labels, headers, cells, crumbs and chips.
 */
export function TruncatedText({ children, className, tooltip, focusable = true, ...props }: Omit<React.ComponentProps<"span">, "title"> & { /** Reachable by keyboard when cut (default). Turn off inside something that is already a focus target, e.g. a grid header button. */ focusable?: boolean; /** Tooltip text when `children` is not a plain string. */ tooltip?: string }) {
  const ref = React.useRef<HTMLSpanElement>(null);
  const [cut, setCut] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const text = tooltip ?? (typeof children === "string" || typeof children === "number" ? String(children) : undefined);
  const measure = () => {
    if (ref.current) setCut(isTruncated(ref.current));
  };
  // Keep `cut` current (mount, resize, content change) so a keyboard user can reach truncated text before any pointer event.
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [children]);
  const span = (
    <span
      ref={ref}
      data-slot="truncated-text"
      tabIndex={truncatedTextAffordances(cut, focusable, text).tabbable ? 0 : undefined}
      onPointerEnter={measure}
      onFocus={measure}
      className={cn("block min-w-0 truncate", className)}
      {...props}
    >
      {children}
    </span>
  );
  if (!text) return span;
  return (
    <TooltipProvider>
      <Tooltip
        open={open && cut}
        onOpenChange={(o) => {
          if (o) measure();
          setOpen(o);
        }}
      >
        <TooltipTrigger asChild>{span}</TooltipTrigger>
        <TooltipContent className="max-w-sm [overflow-wrap:anywhere]">{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
