"use client";

import * as React from "react";
import { Rows3Icon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { currentGroupBy, reconcileGroupBy, toggleGroupBy, type PendingGroupBy } from "./group-by-toggle";
import type { DimensionInfo } from "./report-filters";

/** Group by: a multi-select of the report's dimensions (in definition order). Nothing ticked totals the whole report. */
export function ReportGroupBy({ dimensions, value, onChange }: { dimensions: DimensionInfo[]; value: string[]; onChange(next: string[]): void }) {
  const label = value.length === 0 ? "None" : value.map((k) => dimensions.find((d) => d.key === k)?.label ?? k).join(", ");
  // the URL applies a change a render later: a second tick before that must build on the first, not on the stale prop
  const pending = React.useRef<PendingGroupBy | null>(null);
  // reconciled on commit, not in render: a transition render that sees the new URL can yield before it commits, and a
  // render must not drop pushes that the committed `value` has not caught up with (the render itself only reads, via currentGroupBy)
  React.useLayoutEffect(() => {
    pending.current = reconcileGroupBy(pending.current, value);
  });
  const toggle = (key: string, on: boolean) => {
    const next = toggleGroupBy(dimensions.map((d) => d.key), pending.current, value, key, on);
    pending.current = next;
    onChange(next.queue[next.queue.length - 1]!);
  };
  // eslint-disable-next-line react-hooks/refs -- reads the pending queue so a quick second click builds on the toggle not yet in the URL; the layout effect reconciles it on commit
  const shown = currentGroupBy(pending.current, value);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="xs" data-testid="report-group-by" aria-label={`Group by: ${label}`}>
          <Rows3Icon /> Group by: <span className="max-w-48 truncate">{label}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 space-y-1">
        {dimensions.map((d) => (
          <label key={d.key} className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-sm hover:bg-muted">
            <Checkbox checked={shown.includes(d.key)} onCheckedChange={(c) => toggle(d.key, c === true)} aria-label={d.label} />
            {d.label}
          </label>
        ))}
      </PopoverContent>
    </Popover>
  );
}
