"use client";

import * as React from "react";
import { SearchIcon } from "lucide-react";
import { PageHeader, type Crumb } from "@wb/ui/blocks/page-header";
import { Toolbar, type ToolbarItem } from "@wb/ui/blocks/toolbar";
import { Input } from "@wb/ui/components/input";
import { widestCountLabel } from "./list-model";

/**
 * The one layout of the builder's lists: the page header, then a "List toolbar" (search, filters, a count), then the rows
 * (`children`; an empty state is just the children). The caller owns the data and the filtering (see list-model.ts).
 */
export function BuilderList({
  crumbs,
  actions,
  actionItems,
  search,
  filters = [],
  count,
  children,
}: {
  crumbs: Crumb[];
  actions?: React.ReactNode;
  /** Header actions by priority (collapse into "More" when narrow); use instead of `actions` for more than one button. */
  actionItems?: ToolbarItem[];
  search?: { value: string; onChange(v: string): void; label: string };
  filters?: ToolbarItem[];
  /** "3 workflows" / "2 of 9 workflows" (countLabel); announced politely as it changes. */
  count: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <PageHeader crumbs={crumbs} actions={actions} actionItems={actionItems} />
      <Toolbar
        aria-label="List toolbar"
        search={
          search ? (
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={search.value}
                onChange={(e) => search.onChange(e.target.value)}
                placeholder={search.label}
                aria-label={search.label}
                className="h-7 pl-7 text-xs md:text-xs pointer-coarse:min-h-11"
              />
            </div>
          ) : undefined
        }
        items={filters}
        count={<CountText count={count} />}
      />
      {children}
    </>
  );
}

/**
 * The count, in a box already as wide as its widest form ("N of N things"), so a search narrowing the list does not move the controls
 * beside it. The reserve is written with the widest digit (8; measured in Plus Jakarta Sans, where 0 is the narrowest and 4, 6, 8, 9 the widest) in every place, so "11 of 50" can never be wider than the reserve for
 * "50 of 50". Where the bar caps the box (a 320 px phone) the visible text gives way with an ellipsis, never a lost letter.
 */
function CountText({ count }: { count: string }) {
  const widest = widestCountLabel(count);
  return (
    <span className="inline-grid max-w-full min-w-0">
      <span role="status" className="col-start-1 row-start-1 min-w-0 truncate text-right tabular-nums">{count}</span>
      {widest ? <span aria-hidden className="invisible col-start-1 row-start-1 min-w-0 truncate text-right tabular-nums">{widest.replace(/\d/g, "8")}</span> : null}
    </span>
  );
}
