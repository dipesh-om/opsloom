import { PageHeader } from "@wb/ui/blocks/page-header";
import { Skeleton } from "@wb/ui/components/skeleton";

// Shown inside the shell while a workspace page loads, so navigation keeps the sidebar and shows a skeleton, not a blank area.
export default function WorkspaceLoading() {
  return (
    <>
      <PageHeader crumbs={[{ label: "Loading…" }]} />
      <div role="status" aria-label="Loading" className="space-y-2 p-4">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    </>
  );
}
