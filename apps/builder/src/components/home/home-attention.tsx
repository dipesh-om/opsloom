"use client";

import * as React from "react";
import Link from "next/link";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { Skeleton } from "@wb/ui/components/skeleton";
import { cappedCount, failedLastDay, liveOnly, unpublishedDrafts } from "./home-model";
import { attentionRows, SHOWN_DRAFTS, type HomeShape } from "./home-shape";
import { HOME_PAGE, type HomeData } from "./use-home-data";
import { useRememberShape } from "./use-home-shape";
import { useWorkspace } from "@/lib/workspace";

/** Workflows with an unpublished draft, and runs that failed in the last day. Not drawn when there is nothing to show. */

export function HomeAttention({ data, shape }: { data: HomeData; shape: HomeShape | null }) {
  const { base } = useWorkspace();
  const drafts = unpublishedDrafts(liveOnly(data.workflows.data ?? []));
  const page = data.failed.data;
  const failed = page ? failedLastDay(page.items, page.nextCursor != null, new Date()) : { count: 0, capped: false };
  // a failed load must not read as "nothing needs attention"
  const failedLoad = data.workflows.isError ? data.workflows : data.failed.isError ? data.failed : null;
  const loading = data.workflows.isLoading || data.failed.isLoading;
  // what the last load drew is what is reserved now (nothing on the first load), and what this load draws is remembered for the next
  const seg = base.split("/").pop() ?? "";
  useRememberShape(seg, !loading && !failedLoad, { attention: attentionRows(drafts.length, failed.count) });
  const reserved = shape?.attention ?? 0;
  if (loading && reserved === 0 && drafts.length === 0 && failed.count === 0 && !failedLoad) return null;
  if (drafts.length === 0 && failed.count === 0 && !failedLoad && !loading) return null;
  const hasRows = drafts.length > 0 || failed.count > 0;
  return (
    <section aria-labelledby="home-attention" className="space-y-2">
      <h2 id="home-attention" className={sectionTitleClass}>
        Needs attention
      </h2>
      {loading && !hasRows && (
        // As many rows as the last load of this workspace drew (the same row markup, so the height is the real one).
        <ul data-testid="home-skeleton-attention" aria-hidden className="divide-y rounded-lg border bg-card">
          {Array.from({ length: reserved }, (_, i) => (
            // the row's own box sits inside the li, as the real row's link does: a min-height on the li itself would count its divider (1px) inside the 44px
            <li key={i}>
              <div className="flex items-center gap-3 px-4 py-2 text-sm pointer-coarse:min-h-11">
                <Skeleton className="h-5 flex-1" />
                <StatusBadge tone="warning" className="invisible">Draft</StatusBadge>
              </div>
            </li>
          ))}
        </ul>
      )}
      {hasRows && (
      <ul className="divide-y rounded-lg border bg-card">
        {drafts.slice(0, SHOWN_DRAFTS).map((w) => (
          <li key={w.id}>
            <Link href={`${base}/workflows/${w.id}`} className="flex items-center gap-3 px-4 py-2 text-sm pointer-coarse:min-h-11 outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring">
              <span className="min-w-0 flex-1 truncate">{w.name}</span>
              <span className="sr-only">has an unpublished draft</span>
              <StatusBadge tone="warning">Draft</StatusBadge>
            </Link>
          </li>
        ))}
        {drafts.length > SHOWN_DRAFTS && (
          <li>
            <Link href={`${base}/workflows`} className="block px-4 py-2 text-sm pointer-coarse:min-h-11 text-muted-foreground outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring">
              and {drafts.length - SHOWN_DRAFTS} more with a draft
            </Link>
          </li>
        )}
        {failed.count > 0 && (
          <li>
            <Link href={`${base}/runs?status=failed`} className="flex items-center gap-3 px-4 py-2 text-sm pointer-coarse:min-h-11 outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring">
              <span className="min-w-0 flex-1 truncate">Runs failed in the last 24 hours</span>
              <StatusBadge tone="danger">{cappedCount(failed.count, failed.capped && failed.count >= HOME_PAGE)}</StatusBadge>
            </Link>
          </li>
        )}
      </ul>
      )}
      {failedLoad && <ErrorState variant="inline" title="Couldn't load everything that needs attention" onRetry={() => void failedLoad.refetch()} retrying={failedLoad.isRefetching} />}
    </section>
  );
}
