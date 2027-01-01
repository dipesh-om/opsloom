"use client";

import * as React from "react";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Skeleton } from "@wb/ui/components/skeleton";

/** One block of Home: a named region that loads and fails on its own, with a skeleton of its own size and its own retry. */
export function HomeBlock({
  id,
  title,
  query,
  skeleton = "h-16",
  placeholder,
  noun,
  children,
}: {
  id: string;
  title: string;
  query?: { isPending: boolean; isError: boolean; refetch: () => unknown; isRefetching?: boolean };
  /** The skeleton's height class. */
  skeleton?: string;
  /** Drawn instead of the one skeleton block while loading (a placeholder with its own shape). */
  placeholder?: React.ReactNode;
  /** What failed to load, for "Couldn't load …"; the title lower-cased when absent. */
  noun?: string;
  children: React.ReactNode;
}) {
  const headingId = `home-${id}`;
  return (
    <section aria-labelledby={headingId} className="space-y-2">
      <h2 id={headingId} className={sectionTitleClass}>
        {title}
      </h2>
      {query?.isPending ? (
        (placeholder ?? <Skeleton className={`w-full ${skeleton}`} />)
      ) : query?.isError ? (
        <ErrorState variant="inline" title={`Couldn't load ${noun ?? title.toLowerCase()}`} onRetry={() => void query.refetch()} retrying={query.isRefetching} />
      ) : (
        children
      )}
    </section>
  );
}
