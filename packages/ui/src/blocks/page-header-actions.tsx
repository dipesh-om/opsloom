"use client";

import * as React from "react";
import { partitionToolbarItems, TOOLBAR_COLLAPSE_BELOW } from "../lib/toolbar-overflow";
import { ToolbarMore, useBorderBoxWidth, type ToolbarItem } from "./toolbar";

/**
 * Page header actions by priority (DESIGN.md §4.7): the same rule as the Toolbar, decided from the header's own width.
 * Priority 1 (the primary action) stays; lower priorities move, in order, into one "More" menu on a narrow header.
 */
export function PageHeaderActions({ items, collapseBelow = TOOLBAR_COLLAPSE_BELOW }: { items: ToolbarItem[]; collapseBelow?: Record<2 | 3, number> }) {
  const ref = React.useRef<HTMLDivElement>(null);
  // The header is the measured box: the crumbs share it, so it is the honest "how much room is there" signal.
  const [header, setHeader] = React.useState<HTMLElement | null>(null);
  // Before the header is measured nothing collapses (so desktop never flashes a menu); a phone's server HTML therefore shows the full bar until hydration, then collapses before paint.
  React.useLayoutEffect(() => {
    setHeader(ref.current?.closest<HTMLElement>("[data-slot=page-header]") ?? null);
  }, []);
  const headerRef = React.useMemo(() => ({ current: header }), [header]);
  const width = useBorderBoxWidth(headerRef);
  const { inBar, inMenu } = partitionToolbarItems(items, width, collapseBelow);
  return (
    <div ref={ref} data-slot="page-header-actions" data-measured={width > 0 ? "true" : undefined} className="-m-1 ml-auto flex max-w-[80%] shrink-0 items-center gap-1.5 overflow-x-auto p-1 [&>*]:shrink-0">
      {inBar.map((i) => (
        <React.Fragment key={i.id}>{i.content}</React.Fragment>
      ))}
      {inMenu.length > 0 && <ToolbarMore items={inMenu} align="end" />}
    </div>
  );
}
