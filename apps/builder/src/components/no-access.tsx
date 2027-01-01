import Link from "next/link";
import { LockIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { workspaceSegment } from "@wb/core/types/tenancy";
import { sectionAccess, type NavKey } from "@/lib/nav";

const permissionText = (key: string) => {
  const words = key.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Shown instead of a gated page when the caller lacks its permission: says what is missing and where to go next. */
export async function NoAccess({ ws, section }: { ws: string; section: NavKey }) {
  const { workspace } = await loadWorkspaceContext(ws, "builder");
  const { label, permissions } = sectionAccess(section);
  const needed = permissions.map(permissionText).join(", ");
  return (
    <>
      <PageHeader crumbs={[{ label }]} />
      <EmptyState
        className="py-24"
        icon={<LockIcon />}
        title={`You don't have access to ${label}`}
        description={`${needed ? `It needs one of these permissions: ${needed}. ` : ""}Ask a workspace admin to grant access.`}
        action={
          <Button asChild size="sm" variant="outline">
            <Link href={`/w/${workspaceSegment(workspace)}`}>Back to workspace</Link>
          </Button>
        }
      />
    </>
  );
}
