"use client";

import Link from "next/link";
import { cn } from "@wb/ui/lib/utils";
import { Skeleton } from "@wb/ui/components/skeleton";
import { cappedCount } from "./home-model";

type Tile = { id: string; label: string; testId: string; value: string; href?: string; tone?: string };

function TileBox({ t }: { t: Tile }) {
  const body = (
    <>
      <span role="status" data-testid={t.testId} className={cn("text-2xl font-semibold tabular-nums", t.tone)}>{t.value}</span>
      <span className="text-sm text-muted-foreground">{t.label}</span>
    </>
  );
  const cls = "flex min-h-18 flex-col justify-between rounded-lg border bg-card p-3";
  const link = "outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring"; // the opaque 3px ring, as on the Due block (the faded ring is under 3:1 against the page); the 12px grid gap leaves room for it
  return t.href ? (
    t.href.startsWith("#") ? <a href={t.href} onClick={() => requestAnimationFrame(() => document.getElementById(t.href!.slice(1))?.focus())} className={cn(cls, link)}>{body}</a> : <Link href={t.href} prefetch={false} className={cn(cls, link)}>{body}</Link>
  ) : <div className={cls}>{body}</div>;
}

export function TileSkeleton() {
  return <Skeleton className="min-h-18 rounded-lg" />;
}

/** The count tiles. Waiting is always there; the two due-date tiles only when `due` is given. */
export function HomeSummary({ waiting, due, tasksHref }: { waiting: { count: number; hasMore: boolean } | "loading" | "error"; due: { overdue: number; atRisk: number; hasMore: [boolean, boolean] } | null; tasksHref: string }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {waiting === "loading" ? <TileSkeleton /> : waiting === "error" ? (
        <TileBox t={{ id: "w", label: "Waiting on you", testId: "home-tile-waiting", value: "–", href: tasksHref }} />
      ) : (
        <TileBox t={{ id: "w", label: "Waiting on you", testId: "home-tile-waiting", value: cappedCount(waiting.count, waiting.hasMore), href: tasksHref }} />
      )}
      {due && (
        <>
          <TileBox t={{ id: "o", label: "Overdue", testId: "home-tile-overdue", value: cappedCount(due.overdue, due.hasMore[0]), href: due.overdue > 0 ? "#home-due" : undefined, tone: due.overdue > 0 ? "text-danger-foreground" : undefined }} />
          <TileBox t={{ id: "a", label: "At risk", testId: "home-tile-at-risk", value: cappedCount(due.atRisk, due.hasMore[1]), href: due.atRisk > 0 ? "#home-due" : undefined, tone: due.atRisk > 0 ? "text-warning-foreground" : undefined }} />
        </>
      )}
    </div>
  );
}
