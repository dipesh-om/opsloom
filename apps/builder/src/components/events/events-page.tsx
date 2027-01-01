"use client";

import { usePathname, useRouter } from "next/navigation";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import * as React from "react";
import { createLatest } from "@/lib/latest";
import { useRunsRealtime } from "@/lib/use-runs-realtime";
import { EventTypesTab } from "./event-types-tab";
import { EventsTab } from "./events-tab";
import { JobsTab } from "./jobs-tab";
import { applyLedgerChange, eventFilters, jobFilters, ledgerSearch, ledgerStateFromParams, parseTab, type LedgerFilters, type LedgerState, type LedgerTab } from "./ledger-filters";
import type { RawParams } from "../runs/runs-filters";

/**
 * Events & jobs (needs monitor_runs; the route checks it). The tab and the filters live in the URL (`params` are the
 * page's `searchParams`); one realtime channel keeps every ledger fresh.
 */
export function EventsPage({ params }: { params: RawParams }) {
  const router = useRouter();
  const pathname = usePathname();
  const tab = parseTab(params.tab);
  const live = useRunsRealtime();
  // Changes build on the latest requested state: `params` (the page's props) lags the URL by a server round trip.
  const fromUrl = ledgerStateFromParams(params);
  const urlKey = ledgerSearch(fromUrl.tab, fromUrl.filters);
  const [latest] = React.useState(() => createLatest<LedgerState>(fromUrl, (st) => ledgerSearch(st.tab, st.filters)));
  React.useEffect(() => latest.observe(ledgerStateFromParams(params)), [latest, urlKey]); // eslint-disable-line react-hooks/exhaustive-deps -- urlKey is params' content
  const write = (change: (cur: LedgerState) => LedgerState) => {
    const next = latest.update(change);
    router.replace(`${pathname}${ledgerSearch(next.tab, next.filters)}`);
  };
  const go = (t: LedgerTab) => write(() => ({ tab: t, filters: {} }));
  const filter = (change: LedgerFilters) => write((cur) => applyLedgerChange(cur, change));

  return (
    <Tabs value={tab} onValueChange={(v) => go(v as LedgerTab)} className="gap-0">
      <PageHeader crumbs={[{ label: "Events & jobs" }]}>
        <TabsList className="ml-3 h-7">
          <TabsTrigger value="events" className="text-xs">
            Events
          </TabsTrigger>
          <TabsTrigger value="jobs" className="text-xs">
            Jobs
          </TabsTrigger>
          <TabsTrigger value="types" className="text-xs">
            Event types
          </TabsTrigger>
        </TabsList>
        <span data-testid="live-status" data-status={live} className="ml-auto text-xs text-muted-foreground">
          {live === "live" ? "Live" : live === "connecting" ? "Connecting…" : "Reconnecting…"}
        </span>
      </PageHeader>
      <div className="p-4">
        <TabsContent value="events">
          <EventsTab filters={eventFilters(params)} raw={params} onFilter={filter} />
        </TabsContent>
        <TabsContent value="jobs">
          <JobsTab filters={jobFilters(params)} raw={params} onFilter={filter} />
        </TabsContent>
        <TabsContent value="types">
          <EventTypesTab />
        </TabsContent>
      </div>
    </Tabs>
  );
}
