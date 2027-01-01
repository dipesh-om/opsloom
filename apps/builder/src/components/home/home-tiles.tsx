"use client";

import * as React from "react";
import Link from "next/link";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Skeleton } from "@wb/ui/components/skeleton";
import { homeTiles, liveOnly, type Tile } from "./home-model";
import type { HomeData } from "./use-home-data";
import { useWorkspace } from "@/lib/workspace";

const LABELS: Record<Tile["key"], string> = { modules: "Modules", workflows: "Workflows", forms: "Forms", rules: "Rules" };
const KEYS = ["modules", "workflows", "forms", "rules"] as const;

/**
 * One tile per section the person may open, each linking to its list. A tile whose list is loading holds its place as a skeleton,
 * and one whose list failed says so with a Retry, so the others are not held back and nothing disappears without a word.
 */
export function HomeTiles({ data }: { data: HomeData }) {
  const { base } = useWorkspace();
  const tiles = homeTiles(data.allowed, {
    modules: data.modules.data?.map((m) => ({ tables: m.tables.length })),
    workflows: data.workflows.data && liveOnly(data.workflows.data),
    forms: data.forms.data && liveOnly(data.forms.data),
    rules: data.rules.data && liveOnly(data.rules.data),
  });
  const shown = KEYS.filter((k) => data.allowed.has(k));
  if (shown.length === 0) return null;
  return (
    <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Summary">
      {shown.map((key) => {
        const t = tiles.find((x) => x.key === key);
        const query = data[key];
        return (
          <li key={key} className="min-w-0">
            {t ? (
              <Link
                href={`${base}/${key}`}
                data-testid={`home-tile-${key}`}
                className="block h-full min-h-[5.5rem] rounded-lg border bg-card p-4 outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring"
              >
                <span className="text-sm text-muted-foreground">{LABELS[key]}</span>
                <span role="status" className="block text-2xl tabular-nums">
                  {t.count}
                </span>
                {t.sub && <span className="text-xs text-muted-foreground">{t.sub}</span>}
              </Link>
            ) : query.isError ? (
              <ErrorState variant="inline" title={`Couldn't load ${LABELS[key].toLowerCase()}`} onRetry={() => void query.refetch()} retrying={query.isRefetching} />
            ) : (
              // The loaded tile's own markup, invisible, so the height is the real one: Modules always has a second line ("0 tables"), which makes the whole row taller.
              <Skeleton data-testid="home-skeleton-tiles" aria-hidden className="block h-full min-h-[5.5rem] w-full border border-transparent p-4">
                <span className="invisible text-sm">{LABELS[key]}</span>
                <span className="invisible block text-2xl tabular-nums">0</span>
                {key === "modules" && <span className="invisible text-xs">0 tables</span>}
              </Skeleton>
            )}
          </li>
        );
      })}
    </ul>
  );
}
