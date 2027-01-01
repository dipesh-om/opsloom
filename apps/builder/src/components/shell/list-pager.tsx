"use client";

import * as React from "react";
import { Button } from "@wb/ui/components/button";

export const LIST_PAGE = 50;

/** Client-side paging for a long list: `visible` is the slice to draw, `pager` the footer (null while the list fits one page). */
export function useListPaging<T>(list: T[], testId: string) {
  const [shown, setShown] = React.useState(LIST_PAGE);
  const visible = list.slice(0, shown);
  const more = visible.length < list.length;
  const pager =
    list.length > LIST_PAGE ? (
      <div className="flex items-center justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
        <span role="status" data-testid={`${testId}-shown`}>{more ? `Showing ${visible.length} of ${list.length}` : `Showing all ${list.length}`}</span>
        <Button type="button" size="sm" variant="outline" data-testid={`${testId}-more`} disabled={!more} onClick={() => setShown((n) => n + LIST_PAGE)}>
          {more ? `Show ${Math.min(LIST_PAGE, list.length - visible.length)} more` : "All shown"}
        </Button>
      </div>
    ) : null;
  return { visible, pager };
}
