import * as React from "react";
import { cn } from "@wb/ui/lib/utils";

export type KeyValueItem = {
  label: React.ReactNode;
  value: React.ReactNode;
  /** Stable key; defaults to the index. */
  key?: string;
};

/**
 * A dense label/value list (Frappe's side-panel fields). `layout="stacked"` puts the label above the value.
 * Empty values (null/undefined/"") render as a muted dash.
 */
export function KeyValue({
  items,
  layout = "inline",
  labelWidth = "7.5rem",
  className,
}: {
  items: KeyValueItem[];
  layout?: "inline" | "stacked";
  labelWidth?: string;
  className?: string;
}) {
  return (
    <dl
      data-slot="key-value"
      className={cn(layout === "inline" ? "grid gap-x-3 gap-y-1.5" : "space-y-2.5", className)}
      style={layout === "inline" ? { gridTemplateColumns: `${labelWidth} minmax(0,1fr)` } : undefined}
    >
      {items.map((item, i) => {
        const empty = item.value === null || item.value === undefined || item.value === "";
        const value = empty ? <span className="text-muted-foreground">—</span> : item.value;
        return layout === "inline" ? (
          <React.Fragment key={item.key ?? i}>
            <dt className="truncate py-0.5 text-sm text-muted-foreground">{item.label}</dt>
            <dd className="min-w-0 py-0.5 text-sm break-words">{value}</dd>
          </React.Fragment>
        ) : (
          <div key={item.key ?? i}>
            <dt className="text-xs text-muted-foreground">{item.label}</dt>
            <dd className="mt-0.5 text-sm break-words">{value}</dd>
          </div>
        );
      })}
    </dl>
  );
}
