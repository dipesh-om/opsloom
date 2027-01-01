import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PlatformHttpError, PlatformWorkspaceDetailDTOSchema } from "@wb/types";
import { platformServer } from "@wb/core/platform/server";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { WorkspaceDetail } from "@/components/workspace-detail";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Workspace" };

export default async function Page({ params }: PageProps<"/workspaces/[id]">) {
  const me = await requirePlatform();
  const { id } = await params;
  const client = await platformServer({ client: "admin" });
  const ws = await client
    .get<unknown>(`/v1/platform/workspaces/${encodeURIComponent(id)}`)
    .then((r) => PlatformWorkspaceDetailDTOSchema.parse(r))
    .catch((e: unknown) => {
      if (e instanceof PlatformHttpError && e.status === 404) notFound();
      throw e;
    });
  return (
    <>
      <PageHeader crumbs={[{ label: "Workspaces", href: "/workspaces" }, { label: ws.name }]} />
      <WorkspaceDetail me={me} ws={ws} />
    </>
  );
}
