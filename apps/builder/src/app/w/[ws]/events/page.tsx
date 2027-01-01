import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { EventsPage } from "@/components/events/events-page";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Events & jobs" };

export default async function EventsRoute({ params, searchParams }: PageProps<"/w/[ws]/events">) {
  const { ws } = await params;
  const query = await searchParams;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  // The ledgers need monitor_runs (the server checks it too); the nav already hides the link without it.
  if (!canOpen(permissions, "events")) {
    return <NoAccess ws={ws} section="events" />;
  }
  return <EventsPage params={query} />;
}
