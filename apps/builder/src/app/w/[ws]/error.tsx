"use client";

import * as React from "react";
import { RouteError } from "@wb/core/shell/route-error";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { BackToWorkspace } from "@/components/back-to-workspace";

// A render error under a workspace page keeps the sidebar and shows a retry in the content area. A suspended
// workspace or an ended break-glass grant keep their own screens (RouteError); a layout error still reaches the root boundary.
export default function WorkspaceError(props: { error: Error & { digest?: string }; retry: () => void }) {
  const { error, retry } = props;
  React.useEffect(() => {
    console.error(error);
  }, [error]);
  const code = (error as { code?: unknown }).code;
  if (code === "workspace_suspended" || code === "break_glass_expired") return <RouteError {...props} />;
  return (
    <>
      <PageHeader crumbs={[{ label: "Error" }]} />
      <ErrorState
        className="py-24"
        title="Something went wrong"
        description={error.digest ? `The page couldn't load (ref ${error.digest}).` : "The page couldn't load."}
        onRetry={() => retry()}
        action={<BackToWorkspace />}
      />
    </>
  );
}
