import { ConstructionIcon } from "lucide-react";
import { PageHeader, type Crumb } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";

/**
 * A route whose v2 feature was removed in the v3 reset. Renders the real page header so the shell looks final;
 * the feature tracks replace each one with the rebuilt screen.
 */
export function PlaceholderPage({
  crumbs,
  title = "Rebuilt in v3",
  description = "This page is being rebuilt on the v3 platform.",
}: {
  crumbs: Crumb[];
  title?: string;
  description?: string;
}) {
  return (
    <>
      <PageHeader crumbs={crumbs} />
      <EmptyState className="py-24" icon={<ConstructionIcon />} title={title} description={description} />
    </>
  );
}
