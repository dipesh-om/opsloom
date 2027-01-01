"use client";

import * as React from "react";
import type { ColumnDTO } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { dotColor, useGroupCounts } from "@wb/core/table-grid";
import type { TableViewState } from "@wb/core/table-grid/state";
import { activePill, nextSeen, noSeenPills, pillItems, togglePill, withoutColumn } from "./count-pills.ts";
import { readHeight, writeHeight } from "./pills-height-memory.ts";

// On a phone (below sm) and with a coarse pointer the strip is ONE line that scrolls sideways: the 44 px pill plus padding and the 1 px border (61 px),
// and the loading placeholder takes the same height. With a mouse from the sm width up the pills WRAP (nothing is hidden: a plain wheel cannot scroll a
// strip with no scrollbar) and the placeholder is the one-line height (32 px pill + padding + border = 49 px).
const SCROLL_LINE = "pointer-coarse:h-[calc(2.75rem+1rem)] pointer-coarse:flex-nowrap pointer-coarse:overflow-x-auto max-sm:h-[calc(2.75rem+1rem)] max-sm:flex-nowrap max-sm:overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
// A strip that scrolls sideways shows no scrollbar, so a pill cut at an edge is the only hint that more are there: that edge fades out (only the edge with more behind it).
type Fade = "none" | "start" | "end" | "both";
const FADE_CLASS: Record<Fade, string> = {
  none: "",
  end: "[-webkit-mask-image:linear-gradient(to_right,#000_calc(100%-28px),transparent)] [mask-image:linear-gradient(to_right,#000_calc(100%-28px),transparent)]",
  start: "[-webkit-mask-image:linear-gradient(to_left,#000_calc(100%-28px),transparent)] [mask-image:linear-gradient(to_left,#000_calc(100%-28px),transparent)]",
  both: "[-webkit-mask-image:linear-gradient(to_right,transparent,#000_28px,#000_calc(100%-28px),transparent)] [mask-image:linear-gradient(to_right,transparent,#000_28px,#000_calc(100%-28px),transparent)]",
};
const PLACEHOLDER = "h-[calc(2rem+1rem+1px)] pointer-coarse:h-[calc(2.75rem+1rem+1px)] max-sm:h-[calc(2.75rem+1rem+1px)]";
// With a mouse from the sm width up the strip wraps; the height it had the last time is reserved (the coarse and max-sm heights above come later and still win: those strips are one line).
const PLACEHOLDER_REMEMBERED = "h-[var(--pills-h)] pointer-coarse:h-[calc(2.75rem+1rem+1px)] max-sm:h-[calc(2.75rem+1rem+1px)]";
const storage = (): Storage | null => { try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; } };
const noSubscription = () => () => {};

/** Scrolls `strip` sideways so `el` is fully inside it clear of the 28 px edge fade (which also leaves room for its focus ring); a strip that does not scroll is left alone. */
function reveal(strip: HTMLElement, el: HTMLElement) {
  const pad = 28; // the width of the edge fade (FADE_CLASS): a pill nearer than that to a faded edge would be half see-through
  if (el.offsetLeft - pad < strip.scrollLeft) strip.scrollLeft = Math.max(0, el.offsetLeft - pad);
  else if (el.offsetLeft + el.offsetWidth + pad > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = el.offsetLeft + el.offsetWidth + pad - strip.clientWidth;
}

const pillClass = (on: boolean, empty = false) =>
  cn(
    "inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 whitespace-nowrap text-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:min-h-11 max-sm:min-h-11",
    on ? "border-primary bg-primary text-primary-foreground" : cn("bg-background hover:bg-accent", empty && "text-muted-foreground"),
  );

/**
 * The count-pills strip above a list (CE-O5): one pill per value of a status or select column, each with the number of
 * rows the list would show with that pill chosen. The counts are the server's group counts for the caller (so row scope
 * applies) with the user's other filters and search, minus this column's own clause; the active pill is that one clause.
 * Choosing a pill sets it (a second click clears it) through the same state the filter bar and the URL use.
 */
export function CountPills({ tableId, column, state, onStateChange, viewAs }: { tableId: string; column: ColumnDTO; state: TableViewState; onStateChange: (next: TableViewState) => void; viewAs?: string }) {
  const others = React.useMemo(() => withoutColumn(state.filters, column.key), [state.filters, column.key]);
  const counts = useGroupCounts(tableId, column.id, { filters: others, search: state.search }, { viewAs });
  const chosen = activePill(state.filters, column.key);
  const items = React.useMemo(() => (counts.data ? pillItems(counts.data) : null), [counts.data]);
  // What this strip has shown so far (see nextSeen): its pills stay and every count keeps the width of the widest one, so
  // typing in the search never narrows the strip or lets it wrap onto one line less. Held in state and updated while
  // rendering (derived from the answer), not in a ref.
  const key = `${tableId}/${column.id}`;
  const [seen, setSeen] = React.useState(() => noSeenPills(key));
  const current = seen.key === key ? seen : noSeenPills(key);
  // A list that opens with a search or other filters (a saved view, a link) gets its FIRST answer already narrowed: the pills
  // the narrowing hides would join later and wrap the strip onto another line. So until the strip has shown anything it is
  // seeded from the same column's answer without filters or search (one extra request, only then), in the server's order.
  const narrowed = others.length > 0 || !!state.search;
  const seeding = narrowed && current.pills.length === 0;
  const seedAnswer = useGroupCounts(tableId, column.id, { filters: [], search: null }, { viewAs, enabled: seeding });
  const waitingForSeed = seeding && !seedAnswer.data && !seedAnswer.isError;
  const seeded = seeding && seedAnswer.data ? nextSeen(current, key, pillItems(seedAnswer.data)) : current;
  const view = items && !waitingForSeed ? nextSeen(seeded, key, items) : seeded;
  if (view !== seen) setSeen(view);
  const countStyle = { minWidth: `${view.digits}ch` };
  // On a phone or a coarse pointer the strip is ONE line that scrolls sideways (ten or more statuses would wrap onto three lines), so the chosen
  // pill is brought into the strip's visible box whenever it changes or the pills first appear (and a focused pill, see onFocus below).
  // Scrolls the strip only, not the page.
  const stripRef = React.useRef<HTMLDivElement>(null);
  const ready = !!items && !waitingForSeed;
  React.useEffect(() => {
    const strip = stripRef.current;
    const on = strip?.querySelector<HTMLElement>("[data-active-pill]");
    if (!strip || !on) return;
    reveal(strip, on);
  }, [chosen?.value, ready]);
  // A mouse wheel only turns vertically, so over a strip that scrolls sideways (a narrow window) it would do nothing. Turn a vertical wheel
  // into a sideways scroll while the strip can still move that way; at either end the wheel falls through to the page. A native listener
  // because React's wheel handler is passive and cannot preventDefault. A strip that wraps (no overflow) is never touched.
  React.useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const onWheel = (e: WheelEvent) => {
      // Ctrl/Meta + wheel is the browser's zoom (and a trackpad pinch): never taken.
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = strip.scrollWidth - strip.clientWidth;
      if (max <= 1) return;
      // Firefox reports a notch in lines (deltaMode 1), not pixels: a line is 16 px.
      const next = Math.min(max, Math.max(0, strip.scrollLeft + e.deltaY * (e.deltaMode === 1 ? 16 : 1)));
      if (next === strip.scrollLeft) return;
      e.preventDefault();
      strip.scrollLeft = next;
    };
    strip.addEventListener("wheel", onWheel, { passive: false });
    return () => strip.removeEventListener("wheel", onWheel);
  }, [ready]);
  // The height the wrapped strip had last time (per table and column), for the placeholder; nothing on the server and on the first paint of a first visit.
  const remembered = React.useSyncExternalStore(noSubscription, () => readHeight(storage(), tableId, column.id), () => null);
  const boxRef = React.useRef<HTMLDivElement>(null);
  // Written once the answer has settled and again when the strip's lines change (a resize): only a strip that wraps (a mouse from the sm width up), never the one-line scrolling strip.
  React.useEffect(() => {
    const strip = stripRef.current;
    const box = boxRef.current;
    if (!strip || !box) return;
    const write = () => { if (getComputedStyle(strip).flexWrap === "wrap") writeHeight(storage(), tableId, column.id, box.getBoundingClientRect().height); };
    write();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(write);
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [ready, view.pills.length, view.digits, tableId, column.id]);
  const [fade, setFade] = React.useState<Fade>("none");
  React.useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const update = () => {
      const more = (left: boolean, right: boolean): Fade => (left && right ? "both" : left ? "start" : right ? "end" : "none");
      setFade(more(strip.scrollLeft > 1, strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1));
    };
    update();
    strip.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(strip);
    return () => { strip.removeEventListener("scroll", update); ro?.disconnect(); };
  }, [ready, view.pills.length, view.digits]); // wider counts widen every pill without adding one, and the strip's own box does not change: the observer would not see it
  if (!items || waitingForSeed) return counts.isError ? null : <div aria-hidden className={`${remembered ? PLACEHOLDER_REMEMBERED : PLACEHOLDER} border-b`} style={remembered ? ({ "--pills-h": `${remembered}px` } as React.CSSProperties) : undefined} />;

  const set = (filters: TableViewState["filters"]) => onStateChange({ ...state, filters });
  return (
    // the divider is on this wrapper, not on the strip: the strip carries the fade mask, and a line under it would fade out with the pills
    <div className="border-b" ref={boxRef}>
    <div role="group" aria-label={`Filter by ${column.label}`} data-testid="count-pills" data-fade={fade} ref={stripRef} onFocus={(e) => { const b = (e.target as HTMLElement).closest("button"); if (b && stripRef.current) reveal(stripRef.current, b); }} className={`flex flex-wrap items-center gap-2 px-3 py-2 ${SCROLL_LINE} ${FADE_CLASS[fade]}`}>
      <button type="button" aria-pressed={!chosen} className={pillClass(!chosen)} onClick={() => set(others)}>
        All <span className="inline-block text-right tabular-nums" style={countStyle} data-testid="count-pill-count">{items.total}{items.partial ? "+" : ""}</span>
      </button>
      {view.pills.map((p) => {
        const on = chosen !== undefined && chosen.value === p.value;
        const dot = dotColor(column.options.choices?.find((c) => c.value === p.value)?.color);
        return (
          <button key={String(p.value)} type="button" aria-pressed={on} data-active-pill={on ? "" : undefined} className={pillClass(on, p.count === 0)} onClick={() => set(togglePill(state.filters, column.key, p.value))}>
            {dot && <span aria-hidden className={cn("size-2 shrink-0 rounded-full", on && "ring-1 ring-current")} style={{ backgroundColor: dot }} />}
            {p.label} <span className="inline-block text-right tabular-nums" style={countStyle} data-testid="count-pill-count">{p.count}</span>
          </button>
        );
      })}
    </div>
    </div>
  );
}
