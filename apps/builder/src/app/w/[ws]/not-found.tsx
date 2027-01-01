import type { Metadata } from "next";
import { FileQuestionIcon } from "lucide-react";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { BackToWorkspace } from "@/components/back-to-workspace";

export const metadata: Metadata = { title: "Page not found" };

// Keeps the sidebar: an unknown URL (via `[...path]`) or a missing record under a workspace lands here.
export default function WorkspaceNotFound() {
  return (
    <>
      <PageHeader crumbs={[{ label: "Not found" }]} />
      <EmptyState
        className="py-24"
        icon={<FileQuestionIcon />}
        title="Page not found"
        description="This page doesn't exist, or the link is out of date. Use the sidebar, or go back to the start."
        action={<BackToWorkspace />}
      />
    </>
  );
}
