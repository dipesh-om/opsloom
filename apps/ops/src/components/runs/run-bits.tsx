"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { runChangedKeys } from "@wb/core/runs/tasks-runs";
import { isMyTasksKey, refetchFresh } from "@wb/core/table-grid/tasks-cache";
import { useBroadcast } from "@wb/core/query/broadcast";
import { createInvalidationQueue } from "./invalidation-queue";
import type { RunChangedPayload, RunStatus } from "@wb/types";
import { realtimeTopics } from "@wb/types";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { cn } from "@wb/ui/lib/utils";

const STATUS_STYLE: Record<RunStatus, string> = {
  running: "bg-info-subtle text-info-foreground",
  completed: "bg-success-subtle text-success-foreground",
  failed: "bg-danger-subtle text-danger-foreground",
  cancelled: "bg-muted text-muted-foreground",
};

export function RunStatusBadge({ status }: { status: RunStatus }) {
  return (
    <span data-testid="run-status" className={cn("inline-flex items-center rounded-sm px-1.5 text-xs leading-5 font-medium capitalize", STATUS_STYLE[status])}>
      {status}
    </span>
  );
}

/** `ws:<ws>:runs` `run_changed` → invalidate My tasks, Recent runs and the run itself (ids only; the data is refetched). */
export function useRunsRealtime(workspaceId: string) {
  const queryClient = useQueryClient();
  // Events within 250 ms (the Builder's window) become one round; the next round waits for the previous refetch (invalidation-queue.ts).
  const [queue] = React.useState(() =>
    createInvalidationQueue<readonly unknown[]>((keys) => Promise.all(keys.map((queryKey) => (isMyTasksKey(queryKey) ? refetchFresh(queryClient, queryKey) : queryClient.invalidateQueries({ queryKey })))), COALESCE_MS),
  );
  React.useEffect(() => () => queue.stop(), [queue]);
  useBroadcast<RunChangedPayload>(realtimeTopics.runs(workspaceId), "run_changed", (payload) => queue.push(runChangedKeys(workspaceId, payload)), () => {
    queue.push([...runChangedKeys(workspaceId, null), ["run"]]); // every open run, not only the lists
  });
}

const COALESCE_MS = 250;

const ALL = "__all"; // Radix Select items cannot have an empty value

/** A filter dropdown (the design-system Select) with an "All ..." choice meaning no filter. */
export function FilterSelect({ label, value, onChange, allLabel, options, className, itemClassName }: { label: string; value: string | undefined; onChange: (value: string | undefined) => void; allLabel: string; options: { value: string; label: string }[]; className?: string; itemClassName?: string }) {
  return (
    <Select value={value ?? ALL} onValueChange={(v) => onChange(v === ALL ? undefined : v)}>
      <SelectTrigger aria-label={label} className={cn("max-w-full text-base data-[size=default]:h-11 sm:text-sm sm:data-[size=default]:h-8", className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {/* A value the list does not (yet) hold, e.g. a shared link, still shows as the selection. */}
        {value !== undefined && !options.some((o) => o.value === value) && <SelectItem value={value}>{value}</SelectItem>}
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} className={itemClassName}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Row-shaped placeholders while a list loads (same row height as the list, so nothing jumps). */
export function ListSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="divide-y">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-2.5">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-3 w-3/4" />
          </div>
          <Skeleton className="h-8 w-20" />
        </div>
      ))}
    </div>
  );
}

/**
 * URL-backed filter state. Derived from `useSearchParams()` (so sidebar links, Back/Forward and reload agree with the
 * page and there is no hydration mismatch; the page must sit in a <Suspense>); written with `router.push`, so Back undoes a filter change as it does on tables and reports.
 */
export function useUrlFilters<F>(parse: (sp: URLSearchParams) => F, write: (f: F, base: URLSearchParams) => URLSearchParams) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const qs = searchParams.toString();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filters = React.useMemo(() => parse(new URLSearchParams(qs)), [qs]);
  const update = React.useCallback(
    (next: F) => {
      const out = write(next, new URLSearchParams(qs)).toString();
      router.push(out ? `${pathname}?${out}` : pathname, { scroll: false });
    },
    [write, qs, router, pathname],
  );
  return [filters, update] as const;
}
