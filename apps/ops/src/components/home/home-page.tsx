"use client";

import { PageHeader } from "@wb/ui/blocks/page-header";
import { useOps } from "@/components/ops-context";
import { useRunsRealtime } from "@/components/runs/run-bits";
import { firstName, showsDue } from "./home-model";
import { HomeDue } from "./home-due";
import { HomeModules } from "./home-modules";
import { HomeRecent } from "./home-recent";
import { HomeSummary } from "./home-summary";
import { HomeWaiting } from "./home-waiting";
import { useHomeDue, useHomeTasks } from "./use-home-data";

/** Home: what waits on the signed-in user, what is late, the modules and the latest activity. Each block loads and fails on its own. */
export function HomePage() {
  const { workspaceId, seg, workspaceName, userName } = useOps();
  useRunsRealtime(workspaceId);
  const tasks = useHomeTasks(workspaceId);
  const due = useHomeDue(workspaceId);

  const waiting = tasks.isPending ? "loading" : tasks.isError ? "error" : { count: tasks.data.total, hasMore: tasks.data.floor };
  const tiles = due.isPending ? null : due.isError || !showsDue(due.data.anyTimedRun) ? null
    : { overdue: due.data.breached.items.length, atRisk: due.data.atRisk.items.length, hasMore: [due.data.breached.nextCursor != null, due.data.atRisk.nextCursor != null] as [boolean, boolean] };
  const showDueBlock = due.isError || (due.data ? showsDue(due.data.anyTimedRun) : false);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader crumbs={[{ label: workspaceName }, { label: "Home" }]} />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 p-4">
          <div>
            <p className="text-xl font-semibold">Hello, {firstName(userName)}</p>
            <p className="text-sm text-muted-foreground">{workspaceName}</p>
          </div>
          <HomeSummary waiting={waiting} due={tiles} tasksHref={`/${seg}/tasks`} />
          {/* One column on a phone: Waiting, Due, Modules, Recent (order-*). From lg: Waiting over two columns, Due and Recent beside it, Modules below. */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <HomeWaiting className="lg:col-span-2" />
            {/* `contents` below lg so the blocks join the single column (and `order-*` applies); a plain column from lg, as before. */}
            <div className="contents lg:flex lg:flex-col lg:gap-6">
              {showDueBlock && <HomeDue q={due} className="order-2 lg:order-none" />}
              <HomeRecent className="order-4 lg:order-none" />
            </div>
            <HomeModules className="order-3 lg:order-none lg:col-span-3" />
          </div>
        </div>
      </div>
    </div>
  );
}
