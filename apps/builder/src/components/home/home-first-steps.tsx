"use client";

import * as React from "react";
import Link from "next/link";
import { CheckCircle2Icon, CircleIcon } from "lucide-react";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Skeleton } from "@wb/ui/components/skeleton";
import { opsUrl } from "@wb/core/urls";
import { firstSteps, liveOnly, showsFirstSteps } from "./home-model";
import type { HomeShape } from "./home-shape";
import type { HomeData } from "./use-home-data";
import { useRememberShape } from "./use-home-shape";
import { useWorkspace } from "@/lib/workspace";

const flagKey = (seg: string) => `wb-first-steps-done:${seg}`;

function readFlag(seg: string): boolean {
  try {
    return localStorage.getItem(flagKey(seg)) === "1";
  } catch {
    return false;
  }
}

/**
 * Four steps with a tick each, until all four are done; then the flag is stored and the block is gone for good, even if a
 * form or module is deleted later. Drawn only for a person who may read all four sources, otherwise it could never finish.
 * Default: the flag is absent, so the block shows until the four steps are done (a browser without storage shows it each visit).
 */
export function HomeFirstSteps({ data, shape }: { data: HomeData; shape: HomeShape | null }) {
  const { base } = useWorkspace();
  const seg = base.split("/").pop() ?? "";
  // `null` on the server and on the hydrating render, the stored flag after: both sides draw nothing until it is known, so a finished workspace never flashes the block
  const completedBefore = React.useSyncExternalStore(
    () => () => {},
    () => readFlag(seg),
    () => null,
  );
  // the four sources the steps are read from; a person who may not read them all never sees the block, it could not finish
  const sources = [data.modules, data.workflows, data.forms, data.runs];
  const eligible = ["modules", "workflows", "forms", "runs"].every((k) => data.allowed.has(k as never));
  const failedSource = sources.find((q) => q.isError);
  const loading = sources.some((q) => q.isLoading);
  const steps =
    eligible && data.modules.data && data.workflows.data && data.forms.data && data.runs.data
      ? // archived workflows are left out, as in the tile and the attention list
        firstSteps({ modules: data.modules.data.map((m) => ({ tables: m.tables.length })), workflows: liveOnly(data.workflows.data), forms: liveOnly(data.forms.data), runs: data.runs.data.items })
      : null;
  const done = !!steps && steps.module && steps.workflow && steps.form && steps.run;
  React.useEffect(() => {
    if (!done) return;
    try {
      localStorage.setItem(flagKey(seg), "1");
    } catch {
      /* no storage: the block still goes away once all four are done */
    }
  }, [done, seg]);
  // whether the block is drawn is remembered for the next load: it reserves its four rows from the first paint instead of mounting after hydration
  const drawn = eligible && completedBefore === false && !(steps && !showsFirstSteps(steps, completedBefore));
  useRememberShape(seg, completedBefore !== null && !failedSource && !loading, { firstSteps: drawn });
  if (!eligible) return null;
  // the server render and the hydrating one do not know the stored flag yet: they draw what the last load drew
  if (completedBefore === null) return shape?.firstSteps ? <FirstStepsSkeleton /> : null;
  if (completedBefore) return null;
  if (steps && !showsFirstSteps(steps, completedBefore)) return null;

  const heading = (
    <h2 id="home-first-steps" className={sectionTitleClass}>
      First steps
    </h2>
  );
  if (!steps) {
    return (
      <section aria-labelledby="home-first-steps" className="space-y-2">
        {heading}
        {failedSource && !loading ? (
          <ErrorState variant="inline" title="Couldn't load the first steps" onRetry={() => sources.filter((q) => q.isError).forEach((q) => void q.refetch())} retrying={sources.some((q) => q.isRefetching)} />
        ) : (
          <FirstStepsRows />
        )}
      </section>
    );
  }

  const items: { done: boolean; label: string; href: string; hint?: string }[] = [
    { done: steps.module, label: "Create a module with a table", href: `${base}/modules` },
    { done: steps.workflow, label: "Create a workflow", href: `${base}/workflows` },
    { done: steps.form, label: "Create a form", href: `${base}/forms` },
    { done: steps.run, label: "Run a workflow", href: opsUrl(`/${seg}`), hint: "Opens the ops panel" },
  ];
  return (
    <section aria-labelledby="home-first-steps" className="space-y-2">
      {heading}
      <ol className="divide-y rounded-lg border bg-card">
        {items.map((s) => (
          <li key={s.label}>
            <Link href={s.href} className="flex items-center gap-3 px-4 py-2 text-sm pointer-coarse:min-h-11 outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring">
              {s.done ? <CheckCircle2Icon className="size-4 text-success-foreground" aria-hidden /> : <CircleIcon className="size-4 text-muted-foreground" aria-hidden />}
              <span className="flex-1">{s.label}</span>
              <span className="sr-only">{s.done ? "Done" : "Not done"}</span>
              {s.hint && <span className="text-xs text-muted-foreground">{s.hint}</span>}
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The four rows the block always has, in the real row markup: the page does not move when they arrive. */
function FirstStepsRows() {
  return (
    <ol data-testid="home-skeleton-first-steps" aria-hidden className="divide-y rounded-lg border bg-card">
      {[0, 1, 2, 3].map((i) => (
        // the row's own box sits inside the li, as the real row's link does (see the Needs attention placeholder)
        <li key={i}>
          <div className="flex items-center gap-3 px-4 py-2 text-sm pointer-coarse:min-h-11">
            <Skeleton className="size-4 rounded-full" />
            <Skeleton className="h-5 flex-1" />
          </div>
        </li>
      ))}
    </ol>
  );
}

function FirstStepsSkeleton() {
  return (
    <section aria-labelledby="home-first-steps" className="space-y-2">
      <h2 id="home-first-steps" className={sectionTitleClass}>
        First steps
      </h2>
      <FirstStepsRows />
    </section>
  );
}
