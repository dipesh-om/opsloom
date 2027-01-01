"use client";

import { Button } from "@wb/ui/components/button";

/** What a form bound to its table's columns shows instead of itself: a short wait, or the failure with a Retry. */
export function ColumnsGateNotice({ gate, onRetry }: { gate: "loading" | "error"; onRetry: () => void }) {
  if (gate === "loading") return <p className="text-sm text-muted-foreground">Loading form…</p>;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      <span>The form could not be loaded.</span>
      <Button type="button" variant="outline" size="sm" className="max-sm:h-11" autoFocus onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
