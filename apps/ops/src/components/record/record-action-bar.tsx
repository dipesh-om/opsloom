"use client";

import * as React from "react";
import { MoreActionsMenu, PrimaryActionButton, type RecordActions } from "./record-header";

/**
 * Below `lg` the record's main action and "More actions" live here, at the bottom of the page and directly above the phone
 * navigation bar, instead of in the header (OPS-C3). The same controls and data as the header's: the page's one
 * `useRecordActions`, whose dialog the page renders. `sticky`, not `fixed`: it takes its own row, so it never covers the
 * page or the sidebar between 768 and 1023px; the offset keeps it above the navigation bar if the page itself ever
 * scrolls. While the table's workflows load it holds its height (the real one: button 28px, 44px for touch, plus padding and border), so the page does not jump when the button arrives; in a
 * short (landscape) window it is tighter.
 */
export function RecordActionBar({ actions: { primary, rest, starting, take, loading } }: { actions: RecordActions }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const shown = !!primary;
  // Its height varies (touch, short window, safe area), so the bar publishes it as --record-action-bar-h while it is on screen; globals.css lifts toasts by it.
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty("--record-action-bar-h", `${el.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty("--record-action-bar-h");
    };
  }, [shown]);
  if (!primary) return loading ? <div aria-hidden className="h-[45px] shrink-0 border-t pointer-coarse:h-[61px] lg:hidden [@media(max-height:500px)]:h-[37px] [@media(max-height:500px)]:pointer-coarse:h-[53px]" /> : null;
  return (
    <div
      ref={ref}
      data-testid="record-action-bar"
      className="sticky bottom-[calc(var(--phone-bar-h)+env(safe-area-inset-bottom))] z-20 flex shrink-0 items-center justify-end gap-2 border-t bg-background px-4 py-2 md:bottom-0 md:pb-[max(0.5rem,env(safe-area-inset-bottom))] lg:hidden [@media(max-height:500px)]:py-1"
    >
      <MoreActionsMenu rest={rest} starting={starting} take={take} />
      <PrimaryActionButton primary={primary} starting={starting} take={take} />
    </div>
  );
}
