import type { Metadata } from "next";
import Link from "next/link";
import { PlusIcon } from "lucide-react";
import { WorkspaceStatusEnum } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { WorkspaceList } from "@/components/workspace-list";
import { canCreateWorkspace } from "@/lib/create-workspace";
import { requirePlatform } from "@/lib/platform";

export const metadata: Metadata = { title: "Workspaces" };

export default async function Page({ searchParams }: { searchParams: Promise<{ status?: string | string[] }> }) {
  const me = await requirePlatform();
  const { status } = await searchParams;
  const parsed = WorkspaceStatusEnum.safeParse(status);
  return (
    <>
      <PageHeader
        crumbs={[{ label: "Workspaces" }]}
        actions={
          canCreateWorkspace(me) ? (
            <Button asChild size="sm">
              <Link href="/workspaces/new">
                <PlusIcon />
                New workspace
              </Link>
            </Button>
          ) : undefined
        }
      />
      <WorkspaceList initialStatus={parsed.success ? parsed.data : "all"} />
    </>
  );
}
