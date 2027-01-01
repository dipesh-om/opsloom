"use client";

import * as React from "react";
import { MoreHorizontalIcon } from "lucide-react";
import { Button } from "../components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/dropdown-menu";
import { partitionToolbarItems, TOOLBAR_PHONE_BELOW, type ToolbarPriority } from "../lib/toolbar-overflow";
import { cn } from "../lib/utils";

type ToolbarItemBase = {
  id: string;
  /** How the item renders in the bar. */
  content: React.ReactNode;
  /** How it reads in the More menu. */
  label: string;
  icon?: React.ReactNode;
  disabled?: boolean;
};

/**
 * Priority 1 is always in the bar (it may need its own UI, e.g. a popover, so `onSelect` is optional). Priority 2 moves into
 * "More" on a narrow toolbar and 3 on a very narrow one; a collapsed item can only be a menu entry, so `onSelect` is required.
 */
export type ToolbarItem = ToolbarItemBase &
  ({ priority: 1; onSelect?: () => void } | { priority: Exclude<ToolbarPriority, 1>; onSelect: () => void });

/** The element's own border-box width (ResizeObserver), 0 until measured. */
export function useBorderBoxWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = React.useState(0);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setWidth(e?.borderBoxSize?.[0]?.inlineSize ?? el.getBoundingClientRect().width));
    ro.observe(el, { box: "border-box" });
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

/** The "More" menu holding the items that collapsed out of a toolbar or page header. */
export function ToolbarMore({ items, align = "start" }: { items: ToolbarItem[]; align?: "start" | "end" }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="outline" data-testid="toolbar-more" aria-label="More actions">
          <MoreHorizontalIcon />
          <span className="max-sm:sr-only">More</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align}>
        {items.map((i) => (
          <DropdownMenuItem key={i.id} disabled={i.disabled} onSelect={() => i.onSelect?.()} className="pointer-coarse:min-h-11">
            {i.icon}
            {i.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The list/table toolbar (DESIGN.md §3, §4.7): `search` (shrinks to min 112px, never collapsed), `items` by priority,
 * `count` pinned right and never collapsed. Items that do not fit move, in order, into one "More" menu, decided from the
 * toolbar's own border-box width (ResizeObserver), so it works beside a sidebar or in a narrow pane. Priority 1 items and the
 * search never collapse: below about 480px (a phone in portrait) the bar wraps: the search on its own row, the items and the count under it; above that the items keep their size and the search gives way, so no control is clipped, scrolled out of its box or covered by the count.
 */
/** Layout numbers of the bar's own classes (gap-2, px-3, the search's min-w-28), used to decide whether one line holds everything. */
const GAP = 8;
const PADDING_X = 24;
const SEARCH_MIN = 112;

export function Toolbar({ search, items, count, className, "aria-label": ariaLabel = "Toolbar" }: { search?: React.ReactNode; items: ToolbarItem[]; count?: React.ReactNode; className?: string; "aria-label"?: string }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const width = useBorderBoxWidth(ref);
  const { inBar, inMenu } = partitionToolbarItems(items, width);
  const phone = width > 0 && width < TOOLBAR_PHONE_BELOW;
  // Between a phone and a laptop the controls keep their size and the search gives way to SEARCH_MIN; when even that is not enough
  // the line wraps (the search, or the count, drops to a row of its own) and the bar grows: min-h-10 with padding and a row gap.
  // Whether it wraps is decided from the boxes, not from where the count happened to land: search at its minimum + the controls
  // + the count (the widest text it has had at this bar width, so typing does not make the bar jump back and forth) + gaps + padding.
  const hasCount = count != null && count !== false;
  const hasSearch = !!search;
  const controlsRef = React.useRef<HTMLDivElement>(null);
  const countRef = React.useRef<HTMLDivElement>(null);
  const widest = React.useRef({ at: 0, w: 0, px: 0 });
  const [wrapped, setWrapped] = React.useState(false);
  const [spare, setSpare] = React.useState(0);
  React.useLayoutEffect(() => {
    const measure = () => {
      const root = ref.current;
      const c = controlsRef.current;
      if (!root || !c) return;
      const rootW = root.clientWidth;
      if (widest.current.at !== rootW) {
        widest.current = { at: rootW, w: 0, px: 0 };
        // another bar width: forget the old room
        if (countRef.current) countRef.current.style.minWidth = ""; // and measure the text itself, not the old inline room still on the box
      }
      if (countRef.current) widest.current.w = Math.max(widest.current.w, Math.min(countRef.current.scrollWidth, rootW * 0.4));
      // the text's own width (fractional, like the box it sits in): an integer room would make the box a fraction of a pixel wider than the text
      if (countRef.current) {
        const text = document.createRange();
        text.selectNodeContents(countRef.current);
        widest.current.px = Math.max(widest.current.px, text.getBoundingClientRect().width);
      }
      // a count that is absent for a moment (a list reloading) keeps the room it had (an empty spacer below): the bar must not unwrap and wrap again
      const countW = widest.current.w;
      // the widest the count has been at this bar width: the box never gives that room back (a search narrowing "12,800 rows" to "3 rows" would widen the search box under the finger). Written by hand, not through state: the clear above is by hand too, and React would not write back a value it thinks it already has.
      // never below the 7ch floor (plus the 0.1em of the one word gap) of the class (an inline min-width replaces it), never more than the box's own cap (max-w-2/5 is 40% of the bar's CONTENT width, a min-width above it would win over the cap)
      const room = Math.min(widest.current.px, (rootW - PADDING_X) * 0.4);
      if (countRef.current) countRef.current.style.minWidth = countW && room > 0 ? `max(calc(7ch + 0.1em), ${room}px)` : "";
      setSpare(countRef.current ? 0 : countW);
      const parts = [hasSearch ? SEARCH_MIN : 0, c.offsetWidth, countW].filter((w) => w > 0);
      setWrapped(parts.reduce((a, b) => a + b, 0) + GAP * Math.max(0, parts.length - 1) + PADDING_X > rootW);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    for (const el of [ref.current, controlsRef.current, countRef.current]) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [hasCount, hasSearch]); // the observed boxes are stable (root, controls, count); a change in what they hold resizes them, which the observer sees
  // A phone bar with nothing to put under the search (no items at all) keeps one line: the count sits beside the search instead of alone on a second row.
  const noControls = inBar.length === 0 && inMenu.length === 0;
  const stacked = (phone && !noControls) || wrapped;
  return (
    <div ref={ref} role="group" aria-label={ariaLabel} data-slot="toolbar" className={cn("flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 border-b px-3", "pointer-coarse:min-h-14", stacked ? "min-h-10 gap-y-2 py-1.5" : "h-10", className)}>
      {search ? <div className={cn("flex-1 shrink", phone && !noControls ? "basis-full" : phone ? "min-w-28" : "max-w-56 min-w-28")}>{search}</div> : null}
      <div ref={controlsRef} className={cn("flex min-w-0 items-center gap-2", phone ? "flex-wrap" : "shrink-0 overflow-clip", noControls && "hidden")}>
        {inBar.map((i) => (
          <React.Fragment key={i.id}>{i.content}</React.Fragment>
        ))}
        {inMenu.length > 0 && <ToolbarMore items={inMenu} />}
      </div>
      {hasCount ? <div ref={countRef} className="ml-auto min-w-[calc(7ch+0.1em)] max-w-2/5 shrink-0 truncate whitespace-nowrap text-right text-xs text-muted-foreground [word-spacing:0.1em]">{count}</div> : null}
      {!hasCount && spare > 0 ? <div aria-hidden className="ml-auto h-4 shrink-0" style={{ width: spare }} /> : null}
    </div>
  );
}
