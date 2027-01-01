import type { Metadata } from "next";
import { CompassIcon } from "lucide-react";
import { listMyWorkspaces } from "@wb/core/server/workspace";
import { NotFoundActions } from "@/components/not-found-actions";

// KNOWN LIMIT (decision 24 Nov, row UI-NOT-FOUND-PROD-FIRST-PAINT, open at low): the not-found page of an UNKNOWN WORKSPACE is Next's bare
// error shell (`notFound()` is thrown by the workspace layout before the first byte; Next 16.3 then answers 404 with an empty
// `<html id="__next_error__">`, no root layout, no init script). It paints light for one frame before the saved dark mode and Violet apply
// after hydration. Revisit when the framework can send a 404 together with the root layout (global-not-found covers only unmatched URLs).
export const metadata: Metadata = { title: "Page not found" };

// An unknown path (a stale bookmark, an old notification link) says so and offers a way back, instead of Next's bare 404.
export default async function NotFound() {
  // The workspaces the person belongs to decide whether "My tasks" has anywhere to go. Signed out, or the platform failing: just the picker link.
  const mine = await listMyWorkspaces("ops").then((l) => l.map((w) => ({ id: w.id, slug: w.slug })), () => []);
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-2 px-6 text-center">
      {/* ALSO a <title> element: on the unknown-workspace bare shell the page's own title (Home, My tasks) would win over `metadata` (measured) */}
      <title>Page not found · Opsloom</title>
      <div className="mb-1 flex size-10 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground [&_svg]:size-5">
        <CompassIcon aria-hidden />
      </div>
      <h1 className="text-sm font-medium">Page not found</h1>
      <p className="max-w-sm text-sm text-muted-foreground">This page does not exist or has moved. Check the address, or go back to your work.</p>
      <NotFoundActions mine={mine} />
    </main>
  );
}
