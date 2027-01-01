import { Suspense } from "react";
import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { ModulesPage } from "@/components/modules/modules-page";
import { NoAccess } from "@/components/no-access";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Modules" };

export default async function ModulesRoute({ params }: PageProps<"/w/[ws]/modules">) {
  const { ws } = await params;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "modules")) {
    return <NoAccess ws={ws} section="modules" />;
  }
  return (
    <Suspense fallback={<p className="p-4 text-sm text-muted-foreground">Loading modules…</p>}>
      <ModulesPage />
    </Suspense>
  );
}
